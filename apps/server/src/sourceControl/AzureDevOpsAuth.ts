import {
  SourceControlProviderError,
  TrimmedNonEmptyString,
  type AzureDevOpsAuthState,
  type AzureDevOpsPatSignInInput,
  type AzureDevOpsSignOutInput,
  type SourceControlHostAuthResult,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { isCommandAvailable } from "@threadlines/shared/shell";
import {
  buildAzureDevOpsOrganizationUrl,
  isValidAzureDevOpsAccountUsername,
  normalizeAzureDevOpsDeviceVerificationUrl,
  normalizeAzureDevOpsOrganization,
} from "@threadlines/shared/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../auth/Services/ServerSecretStore.ts";
import { planCliSpawn } from "../cliSpawn.ts";

export const AZURE_DEVOPS_HOST = "dev.azure.com";
export const AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY =
  "source-control.azure-devops.pat-organizations";
export const AZURE_DEVOPS_ANONYMOUS_USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

const AUTH_OUTPUT_LIMIT = 8_192;
const LIST_OUTPUT_LIMIT = 131_072;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/u;
const NO_REDIRECT_FETCH_INIT: globalThis.RequestInit = { redirect: "manual" };
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const PersistedAzureDevOpsPatOrgEntrySchema = Schema.Struct({
  organization: TrimmedNonEmptyString,
  account: Schema.optional(TrimmedNonEmptyString),
});

const PersistedAzureDevOpsPatOrgsSchema = Schema.Struct({
  version: Schema.Literal(1),
  organizations: Schema.Array(PersistedAzureDevOpsPatOrgEntrySchema),
});

const decodePersistedPatOrgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedAzureDevOpsPatOrgsSchema),
);

const AzureConnectionDataSchema = Schema.Struct({
  authenticatedUser: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      providerDisplayName: Schema.optional(Schema.String),
      customDisplayName: Schema.optional(Schema.String),
      properties: Schema.optional(
        Schema.Struct({
          Account: Schema.optional(
            Schema.Struct({
              $value: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});

const decodeAzureConnectionData = Schema.decodeUnknownOption(
  Schema.fromJsonString(AzureConnectionDataSchema),
);

const AzureAccountNameListSchema = Schema.Array(Schema.NullOr(Schema.String));
const decodeAzureAccountNameList = Schema.decodeUnknownOption(
  Schema.fromJsonString(AzureAccountNameListSchema),
);

export interface AzureDevOpsTrackedPatOrganization {
  readonly organization: string;
  readonly account?: string;
}

export interface AzureDevOpsConnectionIdentity {
  readonly id: string;
  readonly account: string | null;
}

export type AzureDevOpsPatVerificationOutcome =
  | { readonly status: "authenticated"; readonly identity: AzureDevOpsConnectionIdentity }
  | { readonly status: "unauthenticated"; readonly detail: string }
  | { readonly status: "unknown"; readonly detail: string };

export interface AzureDevOpsAuthShape {
  readonly getState: Effect.Effect<AzureDevOpsAuthState>;
  readonly start: Effect.Effect<AzureDevOpsAuthState, SourceControlProviderError>;
  readonly cancel: Effect.Effect<void>;
  readonly signInWithPat: (
    input: AzureDevOpsPatSignInInput,
  ) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
  readonly signOut: (
    input: AzureDevOpsSignOutInput,
  ) => Effect.Effect<SourceControlHostAuthResult, SourceControlProviderError>;
}

export class AzureDevOpsAuth extends Context.Service<AzureDevOpsAuth, AzureDevOpsAuthShape>()(
  "threadlines/source-control/AzureDevOpsAuth",
) {}

interface AzureDevOpsAuthOptions {
  readonly commandAvailable?: (command: string) => boolean;
  readonly environment?: () => NodeJS.ProcessEnv;
  readonly onAuthChanged?: Effect.Effect<void>;
}

const authError = (operation: string, detail: string) =>
  new SourceControlProviderError({ provider: "azure-devops", operation, detail });

const authState = (
  status: AzureDevOpsAuthState["status"],
  message: string | null,
): AzureDevOpsAuthState => ({
  status,
  verificationUrl: null,
  userCode: null,
  message,
});

export function azureCliEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    AZURE_CORE_NO_COLOR: "1",
    AZURE_CORE_COLLECT_TELEMETRY: "false",
    AZURE_CORE_ONLY_SHOW_ERRORS: "false",
  };
}

export function azureDevOpsEnvPat(env: NodeJS.ProcessEnv): string | null {
  const raw = env.AZURE_DEVOPS_EXT_PAT?.trim() ?? "";
  if (raw.length === 0 || CONTROL_CHAR_PATTERN.test(raw)) {
    return null;
  }
  return raw;
}

export function expectedDeviceVerificationUrlForAzureCloud(cloudName: string): string | null {
  const normalized = cloudName.trim().toLowerCase();
  if (normalized === "azurecloud" || normalized === "azureusgovernment") {
    return "https://microsoft.com/devicelogin";
  }
  if (normalized === "azurechinacloud") {
    return "https://microsoft.com/deviceloginchina";
  }
  return null;
}

export function parseAzureDevOpsDevicePrompt(
  output: string,
  expectedVerificationUrl: string,
): { readonly verificationUrl: string; readonly userCode: string } | null {
  const codeMatch =
    /enter the code\s+([A-Z0-9-]{6,24})\b/iu.exec(output) ??
    /\bcode\s+([A-Z0-9-]{6,24})\s+to authenticate/iu.exec(output);
  const userCode = codeMatch?.[1]?.trim();
  if (!userCode) {
    return null;
  }

  let matchedUrl: string | null = null;
  const urlMatches = output.match(/https:\/\/[^\s"'<>]+/gu) ?? [];
  for (const rawCandidate of urlMatches) {
    const cleaned = rawCandidate.replace(/[.,;:!?)]+$/u, "");
    const normalized = normalizeAzureDevOpsDeviceVerificationUrl(cleaned);
    if (normalized !== null && normalized === expectedVerificationUrl) {
      matchedUrl = normalized;
      break;
    }
  }
  if (matchedUrl === null) {
    return null;
  }
  return {
    verificationUrl: matchedUrl,
    userCode,
  };
}

/**
 * Parses `az devops configure -l` output and extracts `[defaults] organization`
 * if it resolves to a valid Azure DevOps cloud organization.
 */
export function parseAzureDevOpsDefaultOrganization(output: string): string | null {
  let inDefaultsSection = false;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (sectionMatch) {
      inDefaultsSection = sectionMatch[1]?.trim().toLowerCase() === "defaults";
      continue;
    }
    if (!inDefaultsSection) {
      continue;
    }
    const kvMatch = /^organization\s*=\s*(.+)$/iu.exec(line);
    if (kvMatch) {
      const value = kvMatch[1]?.trim() ?? "";
      if (value.length === 0) {
        return null;
      }
      return normalizeAzureDevOpsOrganization(value);
    }
  }
  return null;
}

/**
 * Decodes Azure DevOps `_apis/connectionData` and rejects missing or anonymous
 * identities (public projects can return HTTP 200 with the anonymous GUID for
 * invalid or expired tokens).
 */
export function parseAzureDevOpsConnectionIdentity(
  jsonText: string,
): AzureDevOpsConnectionIdentity | null {
  const decoded = decodeAzureConnectionData(jsonText);
  if (Option.isNone(decoded)) {
    return null;
  }
  const user = decoded.value.authenticatedUser;
  const id = user?.id?.trim();
  if (!id || id.toLowerCase() === AZURE_DEVOPS_ANONYMOUS_USER_ID) {
    return null;
  }
  const providerDisplayName = user?.providerDisplayName?.trim();
  if (providerDisplayName?.toLowerCase() === "anonymous") {
    return null;
  }
  const account =
    user?.properties?.Account?.$value?.trim() ||
    user?.customDisplayName?.trim() ||
    providerDisplayName ||
    null;
  return {
    id,
    account: account && account.length > 0 ? account : null,
  };
}

/**
 * Verifies a PAT directly against `https://dev.azure.com/<org>/_apis/connectionData`
 * using Basic auth with redirects disabled, so an invalid PAT can never succeed
 * by falling back to an active Entra CLI session or a 203 HTML login page.
 */
export function verifyAzureDevOpsPatDirect(input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly organization: string;
  readonly token: string;
}): Effect.Effect<AzureDevOpsPatVerificationOutcome> {
  const orgUrl = buildAzureDevOpsOrganizationUrl(input.organization);
  if (orgUrl === null) {
    return Effect.succeed({
      status: "unauthenticated",
      detail: "Enter a valid Azure DevOps organization name or URL.",
    });
  }
  const basic = Buffer.from(`:${input.token}`, "utf8").toString("base64");
  const url = `${orgUrl}/_apis/connectionData?api-version=7.1-preview.1`;
  return input.httpClient
    .execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeader("Authorization", `Basic ${basic}`),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT_FETCH_INIT),
      Effect.timeout("15 seconds"),
      Effect.flatMap((response) => {
        if (response.status === 200) {
          return response.text.pipe(
            Effect.map((body): AzureDevOpsPatVerificationOutcome => {
              const identity = parseAzureDevOpsConnectionIdentity(body);
              if (identity === null) {
                return {
                  status: "unauthenticated",
                  detail: `Azure DevOps rejected the personal access token for ${input.organization}.`,
                };
              }
              return { status: "authenticated", identity };
            }),
            Effect.catch(() =>
              Effect.succeed({
                status: "unknown" as const,
                detail: `Could not read Azure DevOps verification response for ${input.organization}.`,
              }),
            ),
          );
        }
        if (
          response.status === 203 ||
          response.status === 401 ||
          response.status === 403 ||
          (response.status >= 300 && response.status < 400)
        ) {
          return Effect.succeed({
            status: "unauthenticated" as const,
            detail: `Azure DevOps rejected the personal access token for ${input.organization}.`,
          });
        }
        if (response.status === 404) {
          return Effect.succeed({
            status: "unauthenticated" as const,
            detail: `Azure DevOps organization "${input.organization}" was not found or the token cannot access it.`,
          });
        }
        return Effect.succeed({
          status: "unknown" as const,
          detail: `Azure DevOps returned HTTP ${response.status} while verifying ${input.organization}.`,
        });
      }),
      Effect.catch(() =>
        Effect.succeed({
          status: "unknown" as const,
          detail: `Could not reach Azure DevOps to verify the token for ${input.organization}.`,
        }),
      ),
    );
}

function decodeTrackedPatOrganizationsFromBytes(
  rawBytes: Uint8Array,
): Option.Option<ReadonlyArray<AzureDevOpsTrackedPatOrganization>> {
  const decoded = decodePersistedPatOrgs(textDecoder.decode(rawBytes));
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const byOrg = new Map<string, AzureDevOpsTrackedPatOrganization>();
  for (const entry of decoded.value.organizations) {
    const organization = normalizeAzureDevOpsOrganization(entry.organization);
    if (organization === null) {
      continue;
    }
    const account = entry.account?.trim();
    byOrg.set(organization.toLowerCase(), {
      organization,
      ...(account ? { account } : {}),
    });
  }
  return Option.some(
    [...byOrg.values()].toSorted((a, b) => a.organization.localeCompare(b.organization)),
  );
}

export function readTrackedAzureDevOpsPatOrganizations(
  secretStore: Option.Option<ServerSecretStoreShape>,
): Effect.Effect<ReadonlyArray<AzureDevOpsTrackedPatOrganization>> {
  if (Option.isNone(secretStore)) {
    return Effect.succeed([]);
  }
  return secretStore.value.get(AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY).pipe(
    Effect.map((bytes) => {
      if (bytes === null) {
        return [];
      }
      return Option.getOrElse(decodeTrackedPatOrganizationsFromBytes(bytes), () => []);
    }),
    Effect.catch(() => Effect.succeed([])),
  );
}

function readTrackedPatOrganizationsStrict(
  operation: string,
  secretStore: ServerSecretStoreShape,
): Effect.Effect<ReadonlyArray<AzureDevOpsTrackedPatOrganization>, SourceControlProviderError> {
  return Effect.gen(function* () {
    const rawBytes = yield* secretStore
      .get(AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY)
      .pipe(
        Effect.mapError(() =>
          authError(
            operation,
            "Could not read existing Azure DevOps organization records from server storage.",
          ),
        ),
      );
    if (rawBytes === null) {
      return [];
    }
    const decoded = decodeTrackedPatOrganizationsFromBytes(rawBytes);
    if (Option.isNone(decoded)) {
      return yield* authError(
        operation,
        "Existing Azure DevOps organization records could not be decoded.",
      );
    }
    return decoded.value;
  });
}

function writeTrackedPatOrganizations(
  operation: string,
  secretStore: ServerSecretStoreShape,
  organizations: ReadonlyArray<AzureDevOpsTrackedPatOrganization>,
): Effect.Effect<void, SourceControlProviderError> {
  if (organizations.length === 0) {
    return secretStore
      .remove(AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY)
      .pipe(
        Effect.mapError(() =>
          authError(operation, "Could not update saved Azure DevOps organization records."),
        ),
      );
  }
  const payload = JSON.stringify({
    version: 1,
    organizations: [...organizations].toSorted((a, b) =>
      a.organization.localeCompare(b.organization),
    ),
  });
  return secretStore
    .set(AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY, textEncoder.encode(payload))
    .pipe(
      Effect.mapError(() =>
        authError(operation, "Could not save Azure DevOps organization records."),
      ),
    );
}

/** Manages server-side Azure CLI (`az`) Entra device-code login, `az devops` PAT login, and sign-out. */
export const make = Effect.fn("makeAzureDevOpsAuth")(function* (
  options: AzureDevOpsAuthOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);
  const scope = yield* Effect.scope;
  const state = yield* Ref.make(authState("idle", null));
  const lock = yield* Semaphore.make(1);
  const commandAvailable = options.commandAvailable ?? isCommandAvailable;
  const environment = options.environment ?? (() => process.env);
  const onAuthChanged = options.onAuthChanged ?? Effect.void;
  let activeFiber: Fiber.Fiber<void> | null = null;

  const notifyAuthChanged = onAuthChanged.pipe(Effect.catch(() => Effect.void));

  const runAz = Effect.fn("AzureDevOpsAuth.runAz")(function* (
    args: ReadonlyArray<string>,
    runOptions?: {
      readonly stdin?: string;
      readonly captureStdoutLimit?: number;
      readonly captureStderrLimit?: number;
      readonly extraEnv?: NodeJS.ProcessEnv;
    },
  ) {
    const env: NodeJS.ProcessEnv = {
      ...azureCliEnv(environment()),
      ...runOptions?.extraEnv,
    };
    const plan = planCliSpawn("az", args, env);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        plan.command,
        [...plan.args],
        hideWindowsConsole({
          ...plan.options,
          env,
          extendEnv: false,
          stdin: runOptions?.stdin !== undefined ? "pipe" : "ignore",
          forceKillAfter: "5 seconds",
        }),
      ),
    );
    yield* Effect.addFinalizer(() =>
      child
        .kill({ forceKillAfter: "5 seconds" })
        .pipe(Effect.timeoutOption("7 seconds"), Effect.ignore),
    );

    let stdout = "";
    let stderr = "";
    const collectStream = <E>(
      stream: Stream.Stream<Uint8Array, E>,
      limit: number | undefined,
      onText: (chunk: string) => void,
    ) =>
      limit === undefined
        ? Stream.runDrain(stream)
        : Stream.runForEach(Stream.decodeText(stream), (chunk) =>
            Effect.sync(() => {
              onText(chunk);
            }),
          );

    const writeStdin =
      runOptions?.stdin === undefined
        ? Effect.void
        : Stream.run(Stream.encodeText(Stream.make(runOptions.stdin)), child.stdin);

    const [, , , exitCode] = yield* Effect.all(
      [
        writeStdin,
        collectStream(child.stdout, runOptions?.captureStdoutLimit, (chunk) => {
          const limit = runOptions?.captureStdoutLimit ?? 0;
          if (stdout.length < limit) {
            stdout += chunk.slice(0, limit - stdout.length);
          }
        }),
        collectStream(child.stderr, runOptions?.captureStderrLimit, (chunk) => {
          const limit = runOptions?.captureStderrLimit ?? 0;
          if (stderr.length < limit) {
            stderr += chunk.slice(0, limit - stderr.length);
          }
        }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    return { exitCode: Number(exitCode), stdout, stderr };
  });

  const requireAzureDevOpsExtension = (operation: string) =>
    Effect.gen(function* () {
      if (!commandAvailable("az")) {
        return yield* authError(operation, "Install Azure CLI (`az`) before signing in.");
      }
      const extResult = yield* runAz(
        [
          "extension",
          "show",
          "--name",
          "azure-devops",
          "--only-show-errors",
          "--query",
          "name",
          "-o",
          "tsv",
        ],
        { captureStdoutLimit: AUTH_OUTPUT_LIMIT, captureStderrLimit: AUTH_OUTPUT_LIMIT },
      ).pipe(
        Effect.scoped,
        Effect.timeout("10 seconds"),
        Effect.mapError(() =>
          authError(
            operation,
            "Could not verify whether the `azure-devops` CLI extension is installed.",
          ),
        ),
      );
      if (extResult.exitCode !== 0 || extResult.stdout.trim().toLowerCase() !== "azure-devops") {
        return yield* authError(
          operation,
          "Install the `azure-devops` CLI extension (`az extension add --name azure-devops`) before signing in.",
        );
      }
    });

  const detectExpectedDeviceUrl = (operation: string) =>
    runAz(["cloud", "show", "--query", "name", "-o", "tsv", "--only-show-errors"], {
      captureStdoutLimit: AUTH_OUTPUT_LIMIT,
      captureStderrLimit: AUTH_OUTPUT_LIMIT,
    }).pipe(
      Effect.scoped,
      Effect.timeout("10 seconds"),
      Effect.mapError(() =>
        authError(
          operation,
          "Could not detect the active Azure CLI cloud. Run `az login` in a terminal on this server.",
        ),
      ),
      Effect.flatMap((result) => {
        const cloudName = result.exitCode === 0 ? result.stdout.trim() : "";
        if (cloudName.length === 0) {
          return Effect.fail(
            authError(
              operation,
              "Could not detect the active Azure CLI cloud. Run `az login` in a terminal on this server.",
            ),
          );
        }
        const expected = expectedDeviceVerificationUrlForAzureCloud(cloudName);
        if (expected === null) {
          return Effect.fail(
            authError(
              operation,
              `Unsupported Azure cloud "${cloudName}" for in-app sign-in. Run \`az login\` in a terminal on this server.`,
            ),
          );
        }
        return Effect.succeed(expected);
      }),
    );

  const readCurrentEntraUser = runAz(
    ["account", "show", "--query", "user.name", "-o", "tsv", "--only-show-errors"],
    { captureStdoutLimit: AUTH_OUTPUT_LIMIT },
  ).pipe(
    Effect.scoped,
    Effect.timeout("15 seconds"),
    Effect.map((result) => {
      if (result.exitCode !== 0) return null;
      const firstLine = result.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "";
      return firstLine.length > 0 ? firstLine : null;
    }),
    Effect.catch(() => Effect.succeed(null)),
  );

  const runBrowserSignIn = (expectedVerificationUrl: string) =>
    Effect.gen(function* () {
      let output = "";
      const inspectOutput = (chunk: string) =>
        Effect.gen(function* () {
          output = (output + chunk).slice(-AUTH_OUTPUT_LIMIT);
          const prompt = parseAzureDevOpsDevicePrompt(output, expectedVerificationUrl);
          if (!prompt) return;
          yield* Ref.update(state, (current) =>
            current.status === "running"
              ? {
                  ...current,
                  verificationUrl: prompt.verificationUrl,
                  userCode: prompt.userCode,
                  message: "Enter this code on Microsoft to finish signing in to Azure CLI.",
                }
              : current,
          );
        });

      const env: NodeJS.ProcessEnv = {
        ...azureCliEnv(environment()),
        AZURE_CORE_LOGIN_EXPERIENCE_V2: "off",
      };
      const plan = planCliSpawn(
        "az",
        ["login", "--use-device-code", "--allow-no-subscriptions", "--output", "none"],
        env,
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(
          plan.command,
          [...plan.args],
          hideWindowsConsole({
            ...plan.options,
            env,
            extendEnv: false,
            stdin: "ignore",
            forceKillAfter: "5 seconds",
          }),
        ),
      );
      yield* Effect.addFinalizer(() =>
        child
          .kill({ forceKillAfter: "5 seconds" })
          .pipe(Effect.timeoutOption("7 seconds"), Effect.ignore),
      );

      const watch = <E>(stream: Stream.Stream<Uint8Array, E>) =>
        Stream.runForEach(Stream.decodeText(stream), inspectOutput);

      const [, , exitCode] = yield* Effect.all(
        [watch(child.stdout), watch(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );

      if (Number(exitCode) === 0) {
        const account = yield* readCurrentEntraUser;
        yield* notifyAuthChanged;
        yield* Ref.set(
          state,
          authState(
            "succeeded",
            account ? `Signed in to Azure CLI as ${account}.` : "Signed in to Azure CLI.",
          ),
        );
        return;
      }

      const safeSummary = output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !/devicelogin|enter the code|warning:/iu.test(line));
      yield* Ref.set(
        state,
        authState("failed", safeSummary ?? "Azure CLI sign-in did not finish. Try again."),
      );
    }).pipe(
      Effect.scoped,
      Effect.timeout("15 minutes"),
      Effect.catch(() =>
        Ref.update(state, (current) =>
          current.status === "running"
            ? authState("failed", "Azure CLI sign-in did not finish. Try again.")
            : current,
        ),
      ),
    );

  return AzureDevOpsAuth.of({
    getState: Ref.get(state),
    start: Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.status === "running") {
        return current;
      }
      yield* requireAzureDevOpsExtension("signIn");
      const expectedVerificationUrl = yield* detectExpectedDeviceUrl("signIn");
      const next = authState("running", "Starting Microsoft Entra ID sign-in...");
      yield* Ref.set(state, next);
      activeFiber = yield* runBrowserSignIn(expectedVerificationUrl).pipe(
        Effect.interruptible,
        Effect.forkIn(scope),
      );
      return next;
    }).pipe(lock.withPermits(1), Effect.uninterruptible),

    cancel: Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.status !== "running") return;
      yield* Ref.set(state, authState("cancelled", "Azure DevOps sign-in cancelled."));
      if (activeFiber) {
        yield* Fiber.interrupt(activeFiber);
        activeFiber = null;
      }
    }).pipe(lock.withPermits(1), Effect.uninterruptible),

    signInWithPat: (input) =>
      Effect.gen(function* () {
        const organization = normalizeAzureDevOpsOrganization(input.organization);
        const orgUrl = organization === null ? null : buildAzureDevOpsOrganizationUrl(organization);
        if (organization === null || orgUrl === null) {
          return yield* authError(
            "signInWithPat",
            "Enter a valid Azure DevOps organization name or URL (for example contoso or https://dev.azure.com/contoso).",
          );
        }
        const token = input.token.trim();
        if (token.length === 0 || CONTROL_CHAR_PATTERN.test(token)) {
          return yield* authError(
            "signInWithPat",
            "Enter a valid personal access token without line breaks.",
          );
        }
        if (azureDevOpsEnvPat(environment()) !== null) {
          return yield* authError(
            "signInWithPat",
            "AZURE_DEVOPS_EXT_PAT is set on this server and overrides organization tokens stored by `az devops login`. Update or unset AZURE_DEVOPS_EXT_PAT and restart Threadlines before saving organization tokens here.",
          );
        }
        const current = yield* Ref.get(state);
        if (current.status === "running") {
          return yield* authError(
            "signInWithPat",
            "Cancel the in-progress Microsoft Entra ID sign-in before adding an organization token.",
          );
        }
        yield* requireAzureDevOpsExtension("signInWithPat");

        // Verify the PAT directly over HTTPS before mutating the CLI credential
        // store so an invalid token never overwrites a working login and cannot
        // succeed by falling back to an active Entra session.
        const verification = yield* verifyAzureDevOpsPatDirect({
          httpClient,
          organization,
          token,
        });
        if (verification.status !== "authenticated") {
          return yield* authError("signInWithPat", verification.detail);
        }

        const loginResult = yield* runAz(["devops", "login", "--organization", orgUrl], {
          stdin: `${token}\n`,
          captureStderrLimit: AUTH_OUTPUT_LIMIT,
        }).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() =>
            authError(
              "signInWithPat",
              `Could not store the Azure DevOps token for ${organization}.`,
            ),
          ),
        );
        if (loginResult.exitCode !== 0) {
          return yield* authError(
            "signInWithPat",
            `Azure CLI could not save the personal access token for ${organization}.`,
          );
        }

        // Invalidate caches as soon as the CLI credential store mutates so a
        // subsequent tracked-metadata storage error never leaves stale auth state.
        yield* notifyAuthChanged;

        if (Option.isSome(secretStore)) {
          const existing = yield* readTrackedPatOrganizationsStrict(
            "signInWithPat",
            secretStore.value,
          );
          const next = [
            ...existing.filter(
              (entry) => entry.organization.toLowerCase() !== organization.toLowerCase(),
            ),
            {
              organization,
              ...(verification.identity.account ? { account: verification.identity.account } : {}),
            },
          ];
          yield* writeTrackedPatOrganizations("signInWithPat", secretStore.value, next);
        }

        return {
          provider: "azure-devops",
          host: AZURE_DEVOPS_HOST,
          account: verification.identity.account ?? organization,
          message: `Signed in to Azure DevOps organization ${organization}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),

    signOut: (input) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        if (current.status === "running") {
          return yield* authError(
            "signOut",
            "Cancel the in-progress Azure DevOps sign-in before signing out.",
          );
        }
        if (!commandAvailable("az")) {
          return yield* authError("signOut", "Azure CLI is not installed on this server.");
        }

        if (input.mode === "entra") {
          const requestedAccount = input.account.trim();
          if (
            requestedAccount.length === 0 ||
            !isValidAzureDevOpsAccountUsername(requestedAccount)
          ) {
            return yield* authError("signOut", "Invalid Azure CLI account name.");
          }

          const listResult = yield* runAz(
            ["account", "list", "--query", "[].user.name", "-o", "json", "--only-show-errors"],
            { captureStdoutLimit: LIST_OUTPUT_LIMIT, captureStderrLimit: AUTH_OUTPUT_LIMIT },
          ).pipe(
            Effect.scoped,
            Effect.timeout("15 seconds"),
            Effect.mapError(() =>
              authError("signOut", "Could not inspect signed-in Azure CLI accounts."),
            ),
          );
          const listedNames: string[] = [];
          if (listResult.exitCode === 0) {
            const decoded = decodeAzureAccountNameList(listResult.stdout.trim());
            if (Option.isSome(decoded)) {
              for (const entry of decoded.value) {
                const trimmed = entry?.trim();
                if (trimmed) listedNames.push(trimmed);
              }
            }
          }
          if (listedNames.length === 0) {
            const activeUser = yield* readCurrentEntraUser;
            if (activeUser) listedNames.push(activeUser);
          }

          const matched = listedNames.find(
            (name) => name.toLowerCase() === requestedAccount.toLowerCase(),
          );
          if (!matched) {
            return yield* authError(
              "signOut",
              `Azure CLI account "${requestedAccount}" is not currently signed in.`,
            );
          }
          if (!isValidAzureDevOpsAccountUsername(matched)) {
            return yield* authError(
              "signOut",
              "Could not safely pass the Azure CLI account name to `az logout`.",
            );
          }

          const logoutResult = yield* runAz(["logout", "--username", matched], {
            captureStderrLimit: AUTH_OUTPUT_LIMIT,
          }).pipe(
            Effect.scoped,
            Effect.timeout("30 seconds"),
            Effect.mapError(() =>
              authError("signOut", `Could not sign out ${matched} from Azure CLI.`),
            ),
          );
          if (logoutResult.exitCode !== 0) {
            return yield* authError("signOut", `Azure CLI could not sign out ${matched}.`);
          }

          yield* Ref.set(state, authState("idle", null));
          yield* notifyAuthChanged;
          return {
            provider: "azure-devops",
            host: AZURE_DEVOPS_HOST,
            account: matched,
            message: `Signed out ${matched} from Azure CLI.`,
          } satisfies SourceControlHostAuthResult;
        }

        const organization = normalizeAzureDevOpsOrganization(input.organization);
        const orgUrl = organization === null ? null : buildAzureDevOpsOrganizationUrl(organization);
        if (organization === null || orgUrl === null) {
          return yield* authError("signOut", "Invalid Azure DevOps organization name.");
        }
        yield* requireAzureDevOpsExtension("signOut");

        const logoutResult = yield* runAz(["devops", "logout", "--organization", orgUrl], {
          captureStderrLimit: AUTH_OUTPUT_LIMIT,
        }).pipe(
          Effect.scoped,
          Effect.timeout("30 seconds"),
          Effect.mapError(() =>
            authError(
              "signOut",
              `Could not remove the saved Azure DevOps token for ${organization}.`,
            ),
          ),
        );
        const credentialAlreadyMissing =
          logoutResult.exitCode !== 0 &&
          /no credentials|not found|does not exist/iu.test(logoutResult.stderr);
        if (logoutResult.exitCode !== 0 && !credentialAlreadyMissing) {
          return yield* authError(
            "signOut",
            `Azure CLI could not sign out of Azure DevOps organization ${organization}.`,
          );
        }

        // Invalidate caches as soon as the CLI credential store mutates so a
        // subsequent tracked-metadata storage error never leaves stale auth state.
        yield* notifyAuthChanged;

        if (Option.isSome(secretStore)) {
          const existing = yield* readTrackedPatOrganizationsStrict("signOut", secretStore.value);
          const next = existing.filter(
            (entry) => entry.organization.toLowerCase() !== organization.toLowerCase(),
          );
          if (next.length !== existing.length) {
            yield* writeTrackedPatOrganizations("signOut", secretStore.value, next);
          }
        }

        return {
          provider: "azure-devops",
          host: AZURE_DEVOPS_HOST,
          account: organization,
          message: `Signed out of Azure DevOps organization ${organization}.`,
        } satisfies SourceControlHostAuthResult;
      }).pipe(lock.withPermits(1)),
  });
});

export const layer = Layer.effect(AzureDevOpsAuth, make());

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import {
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlProviderAccount,
  type SourceControlProviderAuth,
  type SourceControlRepositoryInfo,
} from "@threadlines/contracts";
import { buildAzureDevOpsOrganizationUrl } from "@threadlines/shared/sourceControl";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import * as AzureDevOpsAuth from "./AzureDevOpsAuth.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";

const AzureAccountListItemSchema = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  isDefault: Schema.optional(Schema.Boolean),
});

const decodeAzureAccountList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(AzureAccountListItemSchema)),
);

function providerError(
  operation: string,
  cause: AzureDevOpsCli.AzureDevOpsCliError,
): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "azure-devops",
    operation,
    detail: cause.detail,
    cause,
  });
}

function parseAzureAuth(input: SourceControlProviderDiscovery.SourceControlAuthProbeInput) {
  const account = input.stdout.trim().split(/\r?\n/)[0]?.trim();

  if (input.exitCode !== 0) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unauthenticated",
      detail:
        SourceControlProviderDiscovery.firstSafeAuthLine(
          SourceControlProviderDiscovery.combinedAuthOutput(input),
        ) ?? "Run `az login` to authenticate Azure CLI.",
    });
  }

  if (account !== undefined && account.length > 0) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "authenticated",
      account,
      host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
      accounts: [
        {
          host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
          account: Option.some(account),
          status: "authenticated",
          active: true,
          source: "cli",
          azureAuthMode: "entra",
          detail: Option.none(),
        },
      ],
    });
  }

  return SourceControlProviderDiscovery.providerAuth({
    status: "unknown",
    host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
    detail: "Azure CLI account status could not be parsed.",
  });
}

export const discovery = {
  type: "cli",
  kind: "azure-devops",
  label: "Azure DevOps",
  executable: "az",
  versionArgs: ["--version"],
  prerequisite: {
    args: [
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
    evaluate: (input) => {
      if (input.exitCode === 0 && input.stdout.trim().toLowerCase() === "azure-devops") {
        return { status: "satisfied" };
      }
      const combined = SourceControlProviderDiscovery.combinedAuthOutput(input);
      if (
        input.exitCode !== 0 &&
        (combined.length === 0 || /not installed|not found/iu.test(combined))
      ) {
        return {
          status: "missing",
          detail:
            "Azure CLI is installed, but the `azure-devops` extension is missing. Run `az extension add --name azure-devops`.",
          installHint:
            "Install the Azure DevOps CLI extension with `az extension add --name azure-devops`.",
        };
      }
      return {
        status: "unknown",
        detail:
          SourceControlProviderDiscovery.firstSafeAuthLine(combined) ??
          "Could not verify whether the `azure-devops` CLI extension is installed.",
      };
    },
    unknownDetail: (cause) =>
      cause instanceof Error && cause.message.trim().length > 0
        ? `Could not verify the \`azure-devops\` CLI extension: ${cause.message.trim()}`
        : "Could not verify whether the `azure-devops` CLI extension is installed.",
  },
  authArgs: ["account", "show", "--query", "user.name", "-o", "tsv"],
  parseAuth: parseAzureAuth,
  installHint:
    "Install the Azure command-line tools (`az`), then enable Azure DevOps support with `az extension add --name azure-devops`.",
} satisfies SourceControlProviderDiscovery.SourceControlCliDiscoverySpec;

export const makeDiscovery = Effect.fn("makeAzureDevOpsDiscovery")(function* (options?: {
  readonly environment?: () => NodeJS.ProcessEnv;
}) {
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const environment = options?.environment ?? (() => process.env);

  const probeAuth: NonNullable<
    SourceControlProviderDiscovery.SourceControlCliDiscoverySpec["probeAuth"]
  > = ({ process, cwd }) =>
    Effect.gen(function* () {
      const env = environment();
      const azEnv = AzureDevOpsAuth.azureCliEnv(env);
      const accounts: SourceControlProviderAccount[] = [];
      let entraProbeDetail: string | undefined;

      const listResult = yield* process
        .run({
          operation: "source-control.discovery.auth",
          command: "az",
          args: [
            "account",
            "list",
            "--query",
            "[].{name:user.name,isDefault:isDefault}",
            "-o",
            "json",
            "--only-show-errors",
          ],
          cwd,
          env: azEnv,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 131_072,
          appendTruncationMarker: false,
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));

      const entraByName = new Map<string, { readonly name: string; readonly isDefault: boolean }>();
      if (listResult !== null && listResult.exitCode === 0) {
        const decoded = decodeAzureAccountList(listResult.stdout.trim());
        if (Option.isSome(decoded)) {
          for (const entry of decoded.value) {
            const name = entry.name?.trim();
            if (!name) continue;
            const key = name.toLowerCase();
            const existing = entraByName.get(key);
            entraByName.set(key, {
              name: existing?.name ?? name,
              isDefault: (existing?.isDefault ?? false) || entry.isDefault === true,
            });
          }
        }
      }

      if (entraByName.size === 0) {
        const showResult = yield* process
          .run({
            operation: "source-control.discovery.auth",
            command: "az",
            args: ["account", "show", "--query", "user.name", "-o", "tsv"],
            cwd,
            env: azEnv,
            allowNonZeroExit: true,
            timeoutMs: 5_000,
            maxOutputBytes: 8_000,
            appendTruncationMarker: false,
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (showResult !== null && showResult.exitCode === 0) {
          const name = showResult.stdout.trim().split(/\r?\n/u)[0]?.trim();
          if (name) {
            entraByName.set(name.toLowerCase(), { name, isDefault: true });
          }
        } else if (showResult !== null) {
          entraProbeDetail = SourceControlProviderDiscovery.firstSafeAuthLine(
            SourceControlProviderDiscovery.combinedAuthOutput(showResult),
          );
        }
      }

      const entraEntries = [...entraByName.values()].toSorted((left, right) =>
        left.name.localeCompare(right.name),
      );
      for (const entry of entraEntries) {
        accounts.push({
          host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
          account: Option.some(entry.name),
          status: "authenticated",
          active: entry.isDefault,
          source: "cli",
          azureAuthMode: "entra",
          detail: Option.none(),
        });
      }

      const envPat = AzureDevOpsAuth.azureDevOpsEnvPat(env);
      if (envPat !== null) {
        const configResult = yield* process
          .run({
            operation: "source-control.discovery.azureConfig",
            command: "az",
            args: ["devops", "configure", "-l", "--only-show-errors"],
            cwd,
            env: azEnv,
            allowNonZeroExit: true,
            timeoutMs: 5_000,
            maxOutputBytes: 16_384,
            appendTruncationMarker: false,
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const defaultOrg =
          configResult !== null && configResult.exitCode === 0
            ? AzureDevOpsAuth.parseAzureDevOpsDefaultOrganization(configResult.stdout)
            : null;

        if (defaultOrg !== null && Option.isSome(httpClient)) {
          const verification = yield* AzureDevOpsAuth.verifyAzureDevOpsPatDirect({
            httpClient: httpClient.value,
            organization: defaultOrg,
            token: envPat,
          });
          accounts.push({
            host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
            organization: defaultOrg,
            account:
              verification.status === "authenticated" && verification.identity.account
                ? Option.some(verification.identity.account)
                : Option.none(),
            status: verification.status,
            source: "env",
            azureAuthMode: "pat",
            detail:
              verification.status === "authenticated"
                ? Option.none()
                : Option.some(verification.detail),
          });
        } else {
          accounts.push({
            host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
            ...(defaultOrg !== null ? { organization: defaultOrg } : {}),
            account: Option.none(),
            status: "unknown",
            source: "env",
            azureAuthMode: "pat",
            detail: Option.some(
              defaultOrg !== null
                ? "AZURE_DEVOPS_EXT_PAT is set and could not be verified automatically."
                : "AZURE_DEVOPS_EXT_PAT is set, but no default organization is configured to verify it.",
            ),
          });
        }
      } else {
        const trackedPatOrgs =
          yield* AzureDevOpsAuth.readTrackedAzureDevOpsPatOrganizations(secretStore);
        const hasEntra = entraEntries.length > 0;
        for (const saved of trackedPatOrgs) {
          if (hasEntra) {
            // When Entra CLI auth is also active, `az devops invoke` falls back
            // to Entra if the keyring PAT was deleted externally, so we cannot
            // verify the keyring PAT in isolation and report `unknown` honestly.
            accounts.push({
              host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
              organization: saved.organization,
              account: saved.account ? Option.some(saved.account) : Option.none(),
              status: "unknown",
              source: "cli",
              azureAuthMode: "pat",
              detail: Option.some(
                "Saved organization token (cannot be verified separately while signed in with Entra ID).",
              ),
            });
            continue;
          }

          const orgUrl = buildAzureDevOpsOrganizationUrl(saved.organization);
          if (orgUrl === null) continue;
          const probeEnv: NodeJS.ProcessEnv = { ...azEnv };
          delete probeEnv.AZURE_DEVOPS_EXT_PAT;
          const probeResult = yield* process
            .run({
              operation: "source-control.discovery.azurePat",
              command: "az",
              args: [
                "devops",
                "invoke",
                "--area",
                "Location",
                "--resource",
                "connectionData",
                "--api-version",
                "7.1-preview",
                "--organization",
                orgUrl,
                "--only-show-errors",
                "-o",
                "json",
              ],
              cwd,
              env: probeEnv,
              allowNonZeroExit: true,
              timeoutMs: 8_000,
              maxOutputBytes: 65_536,
              appendTruncationMarker: false,
            })
            .pipe(Effect.catch(() => Effect.succeed(null)));

          if (probeResult === null) {
            accounts.push({
              host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
              organization: saved.organization,
              account: saved.account ? Option.some(saved.account) : Option.none(),
              status: "unknown",
              source: "cli",
              azureAuthMode: "pat",
              detail: Option.some(`Could not verify the saved token for ${saved.organization}.`),
            });
            continue;
          }

          if (probeResult.exitCode === 0) {
            const identity = AzureDevOpsAuth.parseAzureDevOpsConnectionIdentity(
              probeResult.stdout.trim(),
            );
            if (identity !== null) {
              accounts.push({
                host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
                organization: saved.organization,
                account: Option.fromNullishOr(identity.account ?? saved.account ?? null),
                status: "authenticated",
                source: "cli",
                azureAuthMode: "pat",
                detail: Option.none(),
              });
              continue;
            }
          }

          const combined = SourceControlProviderDiscovery.combinedAuthOutput(probeResult);
          const looksTransient = /timed out|timeout|connection|dns|network|econn|enotfound/iu.test(
            combined,
          );
          accounts.push({
            host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
            organization: saved.organization,
            account: saved.account ? Option.some(saved.account) : Option.none(),
            status: looksTransient ? "unknown" : "unauthenticated",
            source: "cli",
            azureAuthMode: "pat",
            detail: Option.some(
              looksTransient
                ? `Could not reach Azure DevOps to verify ${saved.organization}.`
                : `Saved token for ${saved.organization} is missing or expired. Sign in again or sign out to remove it.`,
            ),
          });
        }
      }

      if (accounts.length === 0) {
        return SourceControlProviderDiscovery.providerAuth({
          status: "unauthenticated",
          detail: entraProbeDetail ?? "Sign in with Microsoft Entra ID or an organization token.",
        });
      }

      const primaryAuthenticated =
        accounts.find(
          (entry) =>
            entry.status === "authenticated" &&
            entry.azureAuthMode === "entra" &&
            entry.active === true,
        ) ??
        accounts.find((entry) => entry.status === "authenticated") ??
        null;
      const status: SourceControlProviderAuth["status"] =
        primaryAuthenticated !== null
          ? "authenticated"
          : accounts.some((entry) => entry.status === "unknown")
            ? "unknown"
            : "unauthenticated";

      return SourceControlProviderDiscovery.providerAuth({
        status,
        account:
          primaryAuthenticated !== null
            ? (Option.getOrUndefined(primaryAuthenticated.account) ??
              primaryAuthenticated.organization)
            : undefined,
        host: AzureDevOpsAuth.AZURE_DEVOPS_HOST,
        accounts,
      });
    });

  return {
    ...discovery,
    probeAuth,
  } satisfies SourceControlProviderDiscovery.SourceControlCliDiscoverySpec;
});

function toChangeRequest(summary: {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt: ChangeRequest["updatedAt"];
  readonly isCrossRepository: boolean;
  readonly autoMergeEnabled: boolean;
}): ChangeRequest {
  return {
    provider: "azure-devops",
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    state: summary.state,
    updatedAt: summary.updatedAt,
    isCrossRepository: summary.isCrossRepository,
    autoMergeEnabled: summary.autoMergeEnabled,
  };
}

export const make = Effect.fn("makeAzureDevOpsSourceControlProvider")(function* () {
  const azure = yield* AzureDevOpsCli.AzureDevOpsCli;

  return SourceControlProvider.SourceControlProvider.of({
    kind: "azure-devops",
    listChangeRequests: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return azure
        .listPullRequests({
          cwd: input.cwd,
          headSelector: input.headSelector,
          ...(source !== undefined ? { source } : {}),
          state: input.state,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(
          Effect.map((items) => items.map(toChangeRequest)),
          Effect.mapError((error) => providerError("listChangeRequests", error)),
        );
    },
    listRecentMergedChangeRequests: (input) =>
      azure
        .listRecentCompletedPullRequests({
          cwd: input.cwd,
          ...(input.context !== undefined ? { context: input.context } : {}),
          limit: input.limit,
        })
        .pipe(Effect.mapError((error) => providerError("listRecentMergedChangeRequests", error))),
    getChangeRequest: (input) =>
      azure.getPullRequest(input).pipe(
        Effect.map(toChangeRequest),
        Effect.mapError((error) => providerError("getChangeRequest", error)),
      ),
    createChangeRequest: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return azure
        .createPullRequest({
          cwd: input.cwd,
          baseBranch: input.baseRefName,
          headSelector: input.headSelector,
          ...(source !== undefined ? { source } : {}),
          ...(input.target !== undefined ? { target: input.target } : {}),
          title: input.title,
          bodyFile: input.bodyFile,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("createChangeRequest", error)));
    },
    getRepositoryCloneUrls: (input) =>
      azure
        .getRepositoryCloneUrls(input)
        .pipe(Effect.mapError((error) => providerError("getRepositoryCloneUrls", error))),
    listRepositories: (input) =>
      azure.listRepositories(input).pipe(
        Effect.map((items) =>
          items.map((item): SourceControlRepositoryInfo => ({
            provider: "azure-devops",
            nameWithOwner: item.nameWithOwner,
            url: item.url,
            sshUrl: item.sshUrl,
          })),
        ),
        Effect.mapError((error) => providerError("listRepositories", error)),
      ),
    createRepository: (input) =>
      azure
        .createRepository(input)
        .pipe(Effect.mapError((error) => providerError("createRepository", error))),
    getDefaultBranch: (input) =>
      azure
        .getDefaultBranch({ cwd: input.cwd })
        .pipe(Effect.mapError((error) => providerError("getDefaultBranch", error))),
    checkoutChangeRequest: (input) =>
      azure
        .checkoutPullRequest({
          cwd: input.cwd,
          reference: input.reference,
          ...(input.context !== undefined ? { remoteName: input.context.remoteName } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("checkoutChangeRequest", error))),
  });
});

export const layer = Layer.effect(SourceControlProvider.SourceControlProvider, make());

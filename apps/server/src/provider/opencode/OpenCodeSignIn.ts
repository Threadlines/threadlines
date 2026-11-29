/**
 * OpenCodeSignIn — structured in-app sign-in for OpenCode 2 via its
 * `client.integration.*` endpoints.
 *
 * Replaces dropping the user into a raw PTY terminal (`opencode auth login`):
 * works on desktop, web, phone, and remote external OpenCode servers. Clients
 * that cannot answer structured questions fall back to `terminalCommand` on
 * local instances (see `OpenCodeDriver`).
 *
 * @module provider/opencode/OpenCodeSignIn
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import type { ProviderAuthQuestion } from "../ProviderDriver.ts";
import {
  type OpenCodeClient,
  OpenCodeError,
  openCodeErrorDetail,
  openCodeErrorStatus,
  runOpenCode,
} from "./OpenCodeClient.ts";
import type { OpenCodeServerManagerShape } from "./OpenCodeServerManager.ts";

const POLL_INTERVAL = Duration.millis(1_500);
const MAX_POLL_DURATION_MS = 10 * 60 * 1_000;
const EXPIRY_GRACE_MS = 10_000;

/** Featured providers shown first in the sign-in picker when available. */
const FEATURED_INTEGRATIONS: ReadonlyArray<string> = [
  "opencode",
  "anthropic",
  "openai",
  "google",
  "github-copilot",
  "openrouter",
];

type IntegrationListResult = Awaited<ReturnType<OpenCodeClient["integration"]["list"]>>;
type IntegrationEntry = IntegrationListResult["data"][number];
type IntegrationMethod = IntegrationEntry["methods"][number];
type InteractiveMethod = Exclude<IntegrationMethod, { readonly type: "env" }>;
type IntegrationFormFields = NonNullable<
  Extract<InteractiveMethod, { readonly form?: unknown }>["form"]
>;
type IntegrationFormField = IntegrationFormFields[number];
type FormAnswerMap = Record<string, string | number | boolean | ReadonlyArray<string>>;

export interface OpenCodeSignInOptions {
  readonly manager: OpenCodeServerManagerShape;
  /** Local working directory; omit for remote servers so they use their own default location. */
  readonly cwd?: string | undefined;
  readonly report: (line: string) => Effect.Effect<void>;
  readonly ask: (question: ProviderAuthQuestion) => Effect.Effect<string | null>;
  readonly showCode: (request: {
    readonly url: string;
    readonly code: string;
    readonly message: string | null;
  }) => Effect.Effect<void>;
  /**
   * Registers a callback for `completeRedirect` when OpenCode returns an
   * `auto` OAuth attempt with `paste: true` (a loopback redirect URL copied
   * from another device's browser).
   */
  readonly registerRedirectCompleter?: (
    complete: ((url: string) => Effect.Effect<void, { readonly message: string }>) | undefined,
  ) => void;
  /** Poll interval override for tests. */
  readonly pollInterval?: Duration.Input;
}

const failure = (message: string) => ({ message });

function isInteractiveMethod(method: IntegrationMethod): method is InteractiveMethod {
  return method.type !== "env";
}

function methodLabel(method: InteractiveMethod): string {
  if ("label" in method && typeof method.label === "string" && method.label.trim().length > 0) {
    return method.label.trim();
  }
  switch (method.type) {
    case "key":
      return "API key";
    case "oauth":
      return "Browser sign-in";
    case "external":
      return "External credentials";
    case "command":
      return "CLI sign-in";
  }
}

function integrationDetail(methods: ReadonlyArray<InteractiveMethod>): string {
  const kinds = new Set<string>();
  for (const method of methods) {
    switch (method.type) {
      case "oauth":
        kinds.add("Sign in");
        break;
      case "key":
        kinds.add("API key");
        break;
      case "external":
        kinds.add("External");
        break;
      case "command":
        kinds.add("CLI");
        break;
    }
  }
  return [...kinds].join(" or ");
}

/**
 * Extracts a short device verification code (for example `ABCD-1234` or
 * `WXYZ-9876`) from OpenCode's OAuth instructions when present, so Threadlines
 * can render its dedicated copy-code banner.
 */
export function extractOpenCodeDeviceCode(instructions: string | undefined): string | undefined {
  if (!instructions) return undefined;
  const labeled = /(?:code|enter)[:\s]+[`"']?([A-Z0-9]{3,6}-[A-Z0-9]{3,6})[`"']?/iu.exec(
    instructions,
  );
  if (labeled?.[1]) return labeled[1].toUpperCase();
  const standalone = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u.exec(instructions);
  return standalone?.[1];
}

function isUnsupportedEndpointError(error: OpenCodeError): boolean {
  const status = openCodeErrorStatus(error);
  return status === 404 || status === 405 || status === 501;
}

function isSensitiveFieldKey(key: string): boolean {
  return /(?:key|secret|token|password|credential)/iu.test(key);
}

function fieldConditionMet(
  field: Extract<IntegrationFormField, { readonly when?: unknown }>,
  answers: FormAnswerMap,
): boolean {
  const conditions = field.when;
  if (!Array.isArray(conditions) || conditions.length === 0) return true;
  return conditions.every((condition) => {
    if (typeof condition !== "object" || condition === null) return true;
    const record = condition as Record<string, unknown>;
    const key = typeof record.key === "string" ? record.key : undefined;
    if (!key) return true;
    const value = answers[key];
    if (record.op === "eq") return value === record.value;
    if (record.op === "neq") return value !== record.value;
    if ("equals" in record) return value === record.equals;
    if ("notEquals" in record) return value !== record.notEquals;
    if ("in" in record && Array.isArray(record.in)) return record.in.includes(value);
    return true;
  });
}

const collectFormAnswers = (
  fields: IntegrationFormFields | undefined,
  options: Pick<OpenCodeSignInOptions, "ask" | "report">,
): Effect.Effect<FormAnswerMap | undefined, { readonly message: string }> =>
  Effect.gen(function* () {
    if (!fields || fields.length === 0) return undefined;
    const answers: FormAnswerMap = {};
    for (const field of fields) {
      if ("hidden" in field && field.hidden) continue;
      if ("when" in field && !fieldConditionMet(field, answers)) continue;
      if (field.type === "external") {
        const heading = field.title?.trim() || field.description?.trim();
        if (heading) yield* options.report(heading);
        yield* options.report(`Sign-in page: ${field.url}`);
        continue;
      }
      const prompt = field.title?.trim() || field.description?.trim() || field.key;
      if (field.type === "boolean") {
        const answer = yield* options.ask({
          kind: "choice",
          message: prompt,
          options: [
            { id: "true", label: "Yes" },
            { id: "false", label: "No" },
          ],
        });
        if (answer === null) return yield* Effect.fail(failure("Sign-in cancelled."));
        answers[field.key] = answer === "true";
        continue;
      }
      if (field.type === "string" && field.options && field.options.length > 0 && !field.custom) {
        const answer = yield* options.ask({
          kind: "choice",
          message: prompt,
          options: field.options.map((option) => ({
            id: String(option.value),
            label: option.label?.trim() || String(option.value),
            ...(option.description?.trim() ? { detail: option.description.trim() } : {}),
          })),
        });
        if (answer === null) return yield* Effect.fail(failure("Sign-in cancelled."));
        answers[field.key] = answer;
        continue;
      }
      if (field.type === "multiselect") {
        const minItems = Math.max(0, field.minItems ?? (field.required ? 1 : 0));
        const maxItems =
          typeof field.maxItems === "number" && field.maxItems > 0 ? field.maxItems : undefined;
        const selected: string[] = [];
        const chosen = new Set<string>();
        const DONE_ID = "__opencode_multiselect_done__";
        while (
          chosen.size < field.options.length &&
          (maxItems === undefined || selected.length < maxItems)
        ) {
          const remaining = field.options.filter((option) => !chosen.has(String(option.value)));
          const canFinish = selected.length >= minItems;
          const stepPrompt =
            selected.length === 0
              ? prompt
              : `${prompt} (${selected.length} selected${minItems > selected.length ? `, choose at least ${minItems}` : ""})`;
          const answer = yield* options.ask({
            kind: "choice",
            message: stepPrompt,
            options: [
              ...(canFinish
                ? [
                    {
                      id: DONE_ID,
                      label: selected.length === 0 ? "Skip" : "Done",
                      ...(selected.length > 0
                        ? { detail: `Selected: ${selected.join(", ")}` }
                        : {}),
                    },
                  ]
                : []),
              ...remaining.map((option) => ({
                id: String(option.value),
                label: option.label?.trim() || String(option.value),
                ...(option.description?.trim() ? { detail: option.description.trim() } : {}),
              })),
            ],
          });
          if (answer === null) return yield* Effect.fail(failure("Sign-in cancelled."));
          if (answer === DONE_ID) break;
          if (!chosen.has(answer)) {
            chosen.add(answer);
            selected.push(answer);
          }
        }
        if (selected.length < minItems) {
          return yield* Effect.fail(
            failure(
              `Select at least ${minItems} option${minItems === 1 ? "" : "s"} for ${prompt}.`,
            ),
          );
        }
        if (selected.length > 0 || field.required) {
          answers[field.key] = selected;
        }
        continue;
      }
      if (field.type === "number" || field.type === "integer") {
        const defaultText =
          typeof field.default === "number" && Number.isFinite(field.default)
            ? String(field.default)
            : undefined;
        const answer = yield* options.ask({
          kind: "text",
          message: prompt,
          ...(defaultText ? { placeholder: defaultText } : {}),
        });
        if (answer === null) return yield* Effect.fail(failure("Sign-in cancelled."));
        const trimmed = answer.trim() || defaultText || "";
        if (!trimmed && !field.required) continue;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || (field.type === "integer" && !Number.isInteger(parsed))) {
          return yield* Effect.fail(failure(`Expected a valid ${field.type} for ${prompt}.`));
        }
        answers[field.key] = parsed;
        continue;
      }
      // String field (with optional placeholder / default / secret masking).
      const placeholder = field.placeholder?.trim() || field.default?.trim();
      const answer = yield* options.ask({
        kind: isSensitiveFieldKey(field.key) ? "secret" : "text",
        message: prompt,
        ...(placeholder ? { placeholder } : {}),
      });
      if (answer === null) return yield* Effect.fail(failure("Sign-in cancelled."));
      const value = answer.trim() || field.default?.trim() || "";
      if (value.length > 0) {
        answers[field.key] = value;
      } else if (field.required) {
        return yield* Effect.fail(failure(`${prompt} is required.`));
      }
    }
    return Object.keys(answers).length > 0 ? answers : undefined;
  });

/**
 * Runs one structured OpenCode provider sign-in flow against the instance's
 * server. Fails with `{ message }` on cancellation or error.
 */
export const runOpenCodeSignIn = (
  options: OpenCodeSignInOptions,
): Effect.Effect<void, { readonly message: string }> =>
  options.manager
    .withServer((active) =>
      Effect.scoped(
        Effect.gen(function* () {
          const client = active.server.client;
          const scope = yield* Scope.Scope;
          const location = options.cwd?.trim() ? { directory: options.cwd.trim() } : undefined;
          const locationParam = location ? { location } : {};
          const pollInterval = options.pollInterval ?? POLL_INTERVAL;

          if (typeof client.integration?.list !== "function") {
            return yield* Effect.fail(
              failure(
                "This OpenCode server does not support in-app sign-in. Update OpenCode or use the terminal sign-in below.",
              ),
            );
          }

          const listed = yield* runOpenCode("integration.list", (signal) =>
            client.integration.list(locationParam, { signal }),
          ).pipe(
            Effect.mapError((error) =>
              isUnsupportedEndpointError(error)
                ? failure(
                    "This OpenCode version does not support in-app sign-in. Update OpenCode or use the terminal sign-in below.",
                  )
                : failure(`Could not load OpenCode providers: ${openCodeErrorDetail(error)}`),
            ),
          );

          const connectable = (listed.data ?? [])
            .map((entry) => ({
              entry,
              methods: (entry.methods ?? []).filter(isInteractiveMethod),
            }))
            .filter((item) => item.methods.length > 0);

          if (connectable.length === 0) {
            return yield* Effect.fail(
              failure("OpenCode listed no providers that can be signed in right now."),
            );
          }

          const featuredOrder = new Map(FEATURED_INTEGRATIONS.map((id, index) => [id, index]));
          const sorted = connectable.toSorted((left, right) => {
            const leftFeatured = featuredOrder.get(left.entry.id);
            const rightFeatured = featuredOrder.get(right.entry.id);
            if (leftFeatured !== undefined && rightFeatured !== undefined) {
              return leftFeatured - rightFeatured;
            }
            if (leftFeatured !== undefined) return -1;
            if (rightFeatured !== undefined) return 1;
            const leftConnected = (left.entry.connections?.length ?? 0) > 0;
            const rightConnected = (right.entry.connections?.length ?? 0) > 0;
            if (leftConnected !== rightConnected) return leftConnected ? -1 : 1;
            return left.entry.name.localeCompare(right.entry.name);
          });

          const chosenIntegrationId = yield* options.ask({
            kind: "choice",
            message: "Choose a provider to connect to OpenCode.",
            options: sorted.map(({ entry, methods }) => {
              const connected = (entry.connections?.length ?? 0) > 0;
              return {
                id: entry.id,
                label: entry.name.trim() || entry.id,
                detail: integrationDetail(methods),
                group: featuredOrder.has(entry.id) ? "Popular" : "Other providers",
                ...(connected ? { configured: true as const } : {}),
              };
            }),
          });
          if (chosenIntegrationId === null) {
            return yield* Effect.fail(failure("Sign-in cancelled."));
          }
          const selected = sorted.find((item) => item.entry.id === chosenIntegrationId);
          if (!selected) {
            return yield* Effect.fail(failure(`Unknown provider '${chosenIntegrationId}'.`));
          }

          let method: InteractiveMethod;
          if (selected.methods.length === 1) {
            method = selected.methods[0]!;
          } else {
            const methodChoices = selected.methods.map((candidate, index) => ({
              id: `${candidate.type}:${"id" in candidate ? candidate.id : index}`,
              candidate,
              label: methodLabel(candidate),
            }));
            const chosenMethodId = yield* options.ask({
              kind: "choice",
              message: `How do you want to connect ${selected.entry.name}?`,
              options: methodChoices.map((choice) => ({
                id: choice.id,
                label: choice.label,
              })),
            });
            if (chosenMethodId === null) {
              return yield* Effect.fail(failure("Sign-in cancelled."));
            }
            const foundMethod = methodChoices.find((choice) => choice.id === chosenMethodId);
            if (!foundMethod) {
              return yield* Effect.fail(failure("Unknown sign-in method."));
            }
            method = foundMethod.candidate;
          }

          const providerName = selected.entry.name.trim() || selected.entry.id;

          switch (method.type) {
            case "key": {
              const answer = yield* collectFormAnswers(method.form, options);
              const apiKey = yield* options.ask({
                kind: "secret",
                message: `Enter your ${providerName} API key.`,
                placeholder: "Paste API key",
              });
              if (apiKey === null) {
                return yield* Effect.fail(failure("Sign-in cancelled."));
              }
              const trimmedKey = apiKey.trim();
              if (trimmedKey.length === 0) {
                return yield* Effect.fail(failure("An API key is required."));
              }
              yield* runOpenCode("integration.connect.key", (signal) =>
                client.integration.connect.key(
                  {
                    integrationID: selected.entry.id,
                    ...locationParam,
                    key: trimmedKey,
                    ...(answer ? { answer } : {}),
                  },
                  { signal },
                ),
              ).pipe(
                Effect.mapError((error) =>
                  failure(`Could not connect ${providerName}: ${openCodeErrorDetail(error)}`),
                ),
              );
              yield* options.report(`Connected ${providerName}.`);
              return;
            }

            case "external": {
              const answer = yield* collectFormAnswers(method.form, options);
              yield* runOpenCode("integration.connect.external", (signal) =>
                client.integration.connect.external(
                  {
                    integrationID: selected.entry.id,
                    ...locationParam,
                    methodID: method.id,
                    ...(answer ? { answer } : {}),
                  },
                  { signal },
                ),
              ).pipe(
                Effect.mapError((error) =>
                  failure(`Could not connect ${providerName}: ${openCodeErrorDetail(error)}`),
                ),
              );
              yield* options.report(`Connected ${providerName}.`);
              return;
            }

            case "oauth": {
              const answer = yield* collectFormAnswers(method.form, options);
              const started = yield* runOpenCode("integration.oauth.connect", (signal) =>
                client.integration.oauth.connect(
                  {
                    integrationID: selected.entry.id,
                    ...locationParam,
                    methodID: method.id,
                    ...(answer ? { answer } : {}),
                  },
                  { signal },
                ),
              ).pipe(
                Effect.mapError((error) =>
                  failure(`Could not start ${providerName} sign-in: ${openCodeErrorDetail(error)}`),
                ),
              );
              const attempt = started.data;
              let settled = false;
              yield* Scope.addFinalizer(
                scope,
                Effect.suspend(() =>
                  settled
                    ? Effect.void
                    : runOpenCode("integration.oauth.cancel", (signal) =>
                        client.integration.oauth.cancel(
                          {
                            integrationID: selected.entry.id,
                            attemptID: attempt.attemptID,
                            ...locationParam,
                          },
                          { signal },
                        ),
                      ).pipe(Effect.ignore),
                ),
              );

              const instructions = attempt.instructions?.trim();
              if (attempt.mode === "code") {
                yield* options.report(`Sign-in page: ${attempt.url}`);
                const pasted = yield* options.ask({
                  kind: "text",
                  message:
                    instructions || `Paste the code from ${providerName} to finish signing in.`,
                  placeholder: "Paste authorization code",
                });
                if (pasted === null) {
                  return yield* Effect.fail(failure("Sign-in cancelled."));
                }
                const code = pasted.trim();
                if (code.length === 0) {
                  return yield* Effect.fail(failure("Authorization code is required."));
                }
                yield* runOpenCode("integration.oauth.complete", (signal) =>
                  client.integration.oauth.complete(
                    {
                      integrationID: selected.entry.id,
                      attemptID: attempt.attemptID,
                      ...locationParam,
                      code,
                    },
                    { signal },
                  ),
                ).pipe(
                  Effect.mapError((error) =>
                    failure(
                      `Could not complete ${providerName} sign-in: ${openCodeErrorDetail(error)}`,
                    ),
                  ),
                );
                settled = true;
                yield* options.report(`Connected ${providerName}.`);
                return;
              }

              if (attempt.paste === true && options.registerRedirectCompleter) {
                const register = options.registerRedirectCompleter;
                register((redirectUrl) =>
                  runOpenCode("integration.oauth.complete", (signal) =>
                    client.integration.oauth.complete(
                      {
                        integrationID: selected.entry.id,
                        attemptID: attempt.attemptID,
                        ...locationParam,
                        code: redirectUrl.trim(),
                      },
                      { signal },
                    ),
                  ).pipe(
                    Effect.mapError((error) =>
                      failure(
                        `Could not complete ${providerName} sign-in: ${openCodeErrorDetail(error)}`,
                      ),
                    ),
                  ),
                );
                yield* Scope.addFinalizer(
                  scope,
                  Effect.sync(() => {
                    register(undefined);
                  }),
                );
              }

              const deviceCode = extractOpenCodeDeviceCode(instructions);
              if (deviceCode) {
                yield* options.showCode({
                  url: attempt.url,
                  code: deviceCode,
                  message: instructions || "Enter this code on the sign-in page.",
                });
              } else {
                if (instructions && !instructions.includes(attempt.url)) {
                  yield* options.report(instructions);
                }
                yield* options.report(`Sign-in page: ${attempt.url}`);
              }

              const startMs = yield* Clock.currentTimeMillis;
              const deadlineMs = Math.min(
                startMs + MAX_POLL_DURATION_MS,
                Number.isFinite(attempt.time.expires) && attempt.time.expires > startMs
                  ? attempt.time.expires + EXPIRY_GRACE_MS
                  : startMs + MAX_POLL_DURATION_MS,
              );
              while (true) {
                yield* Effect.sleep(pollInterval);
                const statusResult = yield* runOpenCode("integration.oauth.status", (signal) =>
                  client.integration.oauth.status(
                    {
                      integrationID: selected.entry.id,
                      attemptID: attempt.attemptID,
                      ...locationParam,
                    },
                    { signal },
                  ),
                ).pipe(
                  Effect.mapError((error) =>
                    failure(
                      `Could not check ${providerName} sign-in status: ${openCodeErrorDetail(error)}`,
                    ),
                  ),
                );
                const state = statusResult.data;
                if (state.status === "complete") {
                  settled = true;
                  yield* options.report(`Connected ${providerName}.`);
                  return;
                }
                if (state.status === "failed") {
                  settled = true;
                  return yield* Effect.fail(
                    failure(state.message?.trim() || `${providerName} sign-in failed.`),
                  );
                }
                if (state.status === "expired") {
                  settled = true;
                  return yield* Effect.fail(
                    failure(`${providerName} sign-in expired before it finished.`),
                  );
                }
                if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
                  return yield* Effect.fail(
                    failure(`${providerName} sign-in timed out before it finished.`),
                  );
                }
              }
            }

            case "command": {
              const started = yield* runOpenCode("integration.command.connect", (signal) =>
                client.integration.command.connect(
                  {
                    integrationID: selected.entry.id,
                    ...locationParam,
                    methodID: method.id,
                  },
                  { signal },
                ),
              ).pipe(
                Effect.mapError((error) =>
                  failure(`Could not start ${providerName} sign-in: ${openCodeErrorDetail(error)}`),
                ),
              );
              const attempt = started.data;
              let settled = false;
              yield* Scope.addFinalizer(
                scope,
                Effect.suspend(() =>
                  settled
                    ? Effect.void
                    : runOpenCode("integration.command.cancel", (signal) =>
                        client.integration.command.cancel(
                          {
                            integrationID: selected.entry.id,
                            attemptID: attempt.attemptID,
                            ...locationParam,
                          },
                          { signal },
                        ),
                      ).pipe(Effect.ignore),
                ),
              );
              yield* options.report(`Waiting for ${providerName} sign-in…`);
              let lastMessage: string | undefined;
              const startMs = yield* Clock.currentTimeMillis;
              const deadlineMs = Math.min(
                startMs + MAX_POLL_DURATION_MS,
                Number.isFinite(attempt.time.expires) && attempt.time.expires > startMs
                  ? attempt.time.expires + EXPIRY_GRACE_MS
                  : startMs + MAX_POLL_DURATION_MS,
              );
              while (true) {
                yield* Effect.sleep(pollInterval);
                const statusResult = yield* runOpenCode("integration.command.status", (signal) =>
                  client.integration.command.status(
                    {
                      integrationID: selected.entry.id,
                      attemptID: attempt.attemptID,
                      ...locationParam,
                    },
                    { signal },
                  ),
                ).pipe(
                  Effect.mapError((error) =>
                    failure(
                      `Could not check ${providerName} sign-in status: ${openCodeErrorDetail(error)}`,
                    ),
                  ),
                );
                const state = statusResult.data;
                if (state.status === "complete") {
                  settled = true;
                  yield* options.report(`Connected ${providerName}.`);
                  return;
                }
                if (state.status === "failed") {
                  settled = true;
                  return yield* Effect.fail(
                    failure(state.message?.trim() || `${providerName} sign-in failed.`),
                  );
                }
                if (state.status === "expired") {
                  settled = true;
                  return yield* Effect.fail(
                    failure(`${providerName} sign-in expired before it finished.`),
                  );
                }
                const message = state.message?.trim();
                if (message && message !== lastMessage) {
                  lastMessage = message;
                  yield* options.report(message);
                }
                if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
                  return yield* Effect.fail(
                    failure(`${providerName} sign-in timed out before it finished.`),
                  );
                }
              }
            }
          }
        }),
      ),
    )
    .pipe(
      Effect.mapError((error): { readonly message: string } =>
        OpenCodeError.is(error)
          ? failure(`Could not reach OpenCode to sign in: ${error.detail}`)
          : error,
      ),
    );

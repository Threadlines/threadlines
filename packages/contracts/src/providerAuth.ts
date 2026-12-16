/**
 * Provider sign-in sessions.
 *
 * Wire shapes for the settings-owned auth flow: Threadlines spawns the
 * provider's own auth command in an ephemeral PTY (never a thread terminal,
 * never persisted) and streams its output back to the Providers settings
 * page.
 *
 * @module providerAuth
 */
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";

const ProviderAuthColsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(1000),
);
const ProviderAuthRowsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(500),
);

/**
 * `login` runs the driver's interactive sign-in (`codex login`,
 * `claude auth login`, Antigravity's Google sign-in); `logout` signs the
 * provider out where it can. `claude-setup-token` is retired: Threadlines no
 * longer saves Claude tokens. It stays in the schema so older clients and
 * servers still decode each other, and a server refuses it as
 * `unsupportedFlow`.
 */
export const ProviderAuthFlow = Schema.Literals([
  "login",
  "claude-setup-token",
  "logout",
  /** Save another ChatGPT login in the same Codex home. */
  "add-account",
  "switch-workspace",
]);
export type ProviderAuthFlow = typeof ProviderAuthFlow.Type;

export const ProviderAuthStartInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flow: ProviderAuthFlow,
  cols: Schema.optional(ProviderAuthColsSchema),
  rows: Schema.optional(ProviderAuthRowsSchema),
  /**
   * The starting client's own id for this request, echoed on the run's
   * `command` event so that client (and only it) knows the run is its own.
   */
  requestId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  /**
   * The starting client shows `question` events and answers them. A flow
   * that asks questions (Pi's) runs the agent's own terminal sign-in instead
   * when this is false or missing, as it is from older clients.
   */
  questions: Schema.optional(Schema.Boolean),
  /** The saved login that owns the target workspace. Older clients use the active login. */
  sessionId: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512))),
  /** For `switch-workspace`: the workspace to switch to (ServerProviderWorkspace.id). */
  workspaceId: Schema.optional(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256))),
});
export type ProviderAuthStartInput = Schema.Codec.Encoded<typeof ProviderAuthStartInput>;

/**
 * Input for the running flow: terminal keystrokes, or, for a browser
 * sign-in, the address the browser ended on (pasted from another device).
 * `flowId` names the run it is meant for; input for an older run is refused.
 */
export const ProviderAuthWriteInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  data: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)),
  flowId: Schema.optional(Schema.String),
  /**
   * `data` is the address a sign-in page ended on in a browser on another
   * device, for the computer to replay to its own loopback listener; never
   * typed into the run's terminal. A browser sign-in takes every write so.
   */
  redirect: Schema.optional(Schema.Boolean),
});
export type ProviderAuthWriteInput = Schema.Codec.Encoded<typeof ProviderAuthWriteInput>;

export const ProviderAuthResizeInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cols: ProviderAuthColsSchema,
  rows: ProviderAuthRowsSchema,
});
export type ProviderAuthResizeInput = Schema.Codec.Encoded<typeof ProviderAuthResizeInput>;

/** `flowId`: stop only that run, so a stale panel can't cancel a newer one. */
export const ProviderAuthStopInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: Schema.optional(Schema.String),
});
export type ProviderAuthStopInput = Schema.Codec.Encoded<typeof ProviderAuthStopInput>;

/**
 * The user's answer to a `pageRequest` (opened the page, or not) or to a
 * `question`: `accept` with the chosen option's id or the typed text in
 * `value`, or `accept: false` to cancel the sign-in. The value can be an API
 * key: the server hands it to the agent and keeps no copy.
 */
export const ProviderAuthRespondInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: Schema.String,
  requestId: Schema.String,
  accept: Schema.Boolean,
  value: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
});
export type ProviderAuthRespondInput = Schema.Codec.Encoded<typeof ProviderAuthRespondInput>;

export const ProviderAuthSubscribeInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ProviderAuthSubscribeInput = Schema.Codec.Encoded<typeof ProviderAuthSubscribeInput>;

/**
 * `idle` is only ever emitted as the first event of a subscription that
 * attached before (or after) a run — it carries no history.
 */
export const ProviderAuthStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "succeeded",
  "failed",
]);
export type ProviderAuthStatus = typeof ProviderAuthStatus.Type;

const ProviderAuthEventBase = Schema.Struct({
  instanceId: ProviderInstanceId,
  createdAt: Schema.String,
});

const ProviderAuthCommandEvent = Schema.Struct({
  ...ProviderAuthEventBase.fields,
  type: Schema.Literal("command"),
  flow: ProviderAuthFlow,
  /** Shell-quoted command, shown under the copy fallback disclosure. */
  command: Schema.String,
  /** Identifies this run for writes and stops. */
  flowId: Schema.optional(Schema.String),
  /** The `requestId` the run was started with. */
  requestId: Schema.optional(Schema.String),
  /** `browser`: no terminal; the flow opens a sign-in page and accepts its final address. */
  surface: Schema.optional(Schema.Literals(["terminal", "browser"])),
  /**
   * Whether the command or agent opens its sign-in page in a browser itself,
   * on the server's computer (`codex login`, Grok). The client that started
   * the run decides from it whether to open the page too:
   * - terminal run: only when this is `false`. Absent (an older server, a
   *   community agent) means open nothing.
   * - browser sign-in: its page works from any device, so it opens unless
   *   this is `true` and the client knows it runs on the server's computer
   *   (the desktop app with its own server).
   */
  opensPageItself: Schema.optional(Schema.Boolean),
});

const ProviderAuthOutputEvent = Schema.Struct({
  ...ProviderAuthEventBase.fields,
  type: Schema.Literal("output"),
  data: Schema.String,
});

const ProviderAuthStatusEvent = Schema.Struct({
  ...ProviderAuthEventBase.fields,
  type: Schema.Literal("status"),
  status: ProviderAuthStatus,
  exitCode: Schema.NullOr(Schema.Int),
  /** Plain-language reason shown when a flow fails. */
  detail: Schema.NullOr(Schema.String),
});

/**
 * The agent asked for a web page to be opened to finish signing in. Nothing
 * opens by itself: the panel shows the address, and the user's click is
 * answered with `providerAuth.respond`. A second event with `settled: true`
 * tells every panel the request was answered or withdrawn.
 */
const ProviderAuthPageRequestEvent = Schema.Struct({
  ...ProviderAuthEventBase.fields,
  type: Schema.Literal("pageRequest"),
  flowId: Schema.String,
  requestId: Schema.String,
  /** Always http or https. */
  url: Schema.String.check(Schema.isMaxLength(4096)),
  /** What the agent says the page is for. */
  message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  /**
   * A one-time code to type on the page (a device sign-in). The panel shows
   * it until the run ends; such a request takes no answer.
   */
  code: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  settled: Schema.Boolean,
});

export const ProviderAuthQuestionKind = Schema.Literals(["choice", "text", "secret"]);
export type ProviderAuthQuestionKind = typeof ProviderAuthQuestionKind.Type;

/** One answer to a `choice` question. */
export const ProviderAuthQuestionOption = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(256)),
  label: Schema.String.check(Schema.isMaxLength(256)),
  /** A second line, e.g. what the option signs in with. */
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  /** Options sharing a group are listed under it, in order of appearance. */
  group: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  /** Already set up, e.g. a provider the agent is signed in to. */
  configured: Schema.optional(Schema.Boolean),
});
export type ProviderAuthQuestionOption = typeof ProviderAuthQuestionOption.Type;

/**
 * The agent asks the user something the sign-in can't go on without: which
 * provider to connect, an API key (`secret`, typed into a password field), or
 * a code from the sign-in page. Answered with `providerAuth.respond`; a second
 * event with `settled: true` tells every panel it was answered or withdrawn.
 */
const ProviderAuthQuestionEvent = Schema.Struct({
  ...ProviderAuthEventBase.fields,
  type: Schema.Literal("question"),
  flowId: Schema.String,
  requestId: Schema.String,
  kind: ProviderAuthQuestionKind,
  message: Schema.String.check(Schema.isMaxLength(1024)),
  placeholder: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  options: Schema.optional(Schema.Array(ProviderAuthQuestionOption).check(Schema.isMaxLength(500))),
  settled: Schema.Boolean,
});

export const ProviderAuthEvent = Schema.Union([
  ProviderAuthCommandEvent,
  ProviderAuthOutputEvent,
  ProviderAuthStatusEvent,
  ProviderAuthPageRequestEvent,
  ProviderAuthQuestionEvent,
]);
export type ProviderAuthEvent = typeof ProviderAuthEvent.Type;

export class ProviderAuthError extends Schema.TaggedError<ProviderAuthError>()(
  "ProviderAuthError",
  {
    instanceId: Schema.String,
    reason: Schema.Literals([
      "unknownInstance",
      "unsupportedFlow",
      "notRunning",
      "spawnFailed",
      "settingsFailed",
      "inputRejected",
    ]),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    const suffix = this.detail ? ` (${this.detail})` : "";
    switch (this.reason) {
      case "unknownInstance":
        return `Unknown provider instance: ${this.instanceId}${suffix}`;
      case "unsupportedFlow":
        return `This provider does not support that sign-in flow: ${this.instanceId}${suffix}`;
      case "notRunning":
        return `No sign-in is running for provider instance: ${this.instanceId}${suffix}`;
      case "spawnFailed":
        return `Could not start the sign-in command for ${this.instanceId}${suffix}`;
      case "settingsFailed":
        return `Could not save credentials for ${this.instanceId}${suffix}`;
      case "inputRejected":
        return this.detail ?? "The sign-in did not accept that input.";
    }
  }
}

import { PROVIDER_DISPLAY_NAMES, ProviderDriverKind } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import type { CheckpointServiceError } from "../checkpointing/Errors.ts";

/**
 * ProviderAdapterValidationError - Invalid adapter API input.
 */
export class ProviderAdapterValidationError extends Schema.TaggedError<ProviderAdapterValidationError>()(
  "ProviderAdapterValidationError",
  {
    provider: Schema.String,
    operation: Schema.String,
    issue: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter validation failed (${this.provider}) in ${this.operation}: ${this.issue}`;
  }
}

/**
 * ProviderAdapterSessionNotFoundError - Adapter-owned session id is unknown.
 */
export class ProviderAdapterSessionNotFoundError extends Schema.TaggedError<ProviderAdapterSessionNotFoundError>()(
  "ProviderAdapterSessionNotFoundError",
  {
    provider: Schema.String,
    threadId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Unknown ${this.provider} adapter thread: ${this.threadId}`;
  }
}

/**
 * ProviderAdapterSessionClosedError - Adapter session exists but is closed.
 */
export class ProviderAdapterSessionClosedError extends Schema.TaggedError<ProviderAdapterSessionClosedError>()(
  "ProviderAdapterSessionClosedError",
  {
    provider: Schema.String,
    threadId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.provider} adapter thread is closed: ${this.threadId}`;
  }
}

/**
 * ProviderAdapterRequestError - Provider protocol request failed or timed out.
 */
export class ProviderAdapterRequestError extends Schema.TaggedError<ProviderAdapterRequestError>()(
  "ProviderAdapterRequestError",
  {
    provider: Schema.String,
    method: Schema.String,
    detail: Schema.String,
    /** Stable machine-readable reason when a caller needs product copy rather
     * than this adapter diagnostic. */
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter request failed (${this.provider}) for ${this.method}: ${this.detail}`;
  }
}

/**
 * Why a steer could not reach its turn, as `ProviderAdapterRequestError.code`.
 * The command reactor reads it: `no-active-turn` means the turn already ended,
 * so the message becomes the next turn at once; `turn-finishing` means the
 * turn is still closing (Stop was pressed, or its visible work is done), so
 * the message waits in the queue until it has.
 */
export type SteerRejection = "no-active-turn" | "turn-finishing";

const STEER_REJECTION_CODES: Record<SteerRejection, string> = {
  "no-active-turn": "steer-no-active-turn",
  "turn-finishing": "steer-turn-finishing",
};

/** An adapter's refusal of a steer: `agent` is the name the user sees. */
export function steerRejectedError(
  provider: string,
  agent: string,
  rejection: SteerRejection,
): ProviderAdapterRequestError {
  return new ProviderAdapterRequestError({
    provider,
    method: "turn/steer",
    code: STEER_REJECTION_CODES[rejection],
    detail:
      rejection === "no-active-turn"
        ? `No active ${agent} turn is available to steer.`
        : `The ${agent} turn is finishing and can't take more input.`,
  });
}

/**
 * The steer rejection an error carries. Providers that answer for themselves
 * (Codex's app server) say "no active turn to steer" in words, not a code.
 */
export function steerRejectionOf(error: ProviderAdapterRequestError): SteerRejection | undefined {
  if (error.method !== "turn/steer") return undefined;
  if (error.code === STEER_REJECTION_CODES["turn-finishing"]) return "turn-finishing";
  if (error.code === STEER_REJECTION_CODES["no-active-turn"]) return "no-active-turn";
  const detail = error.detail.toLowerCase();
  return detail.includes("no active") && detail.includes("turn") && detail.includes("steer")
    ? "no-active-turn"
    : undefined;
}

/**
 * ProviderAdapterProcessError - Provider process lifecycle failure.
 */
export class ProviderAdapterProcessError extends Schema.TaggedError<ProviderAdapterProcessError>()(
  "ProviderAdapterProcessError",
  {
    provider: Schema.String,
    threadId: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter process error (${this.provider}) for thread ${this.threadId}: ${this.detail}`;
  }
}

/**
 * ProviderValidationError - Invalid provider API input.
 */
export class ProviderValidationError extends Schema.TaggedError<ProviderValidationError>()(
  "ProviderValidationError",
  {
    operation: Schema.String,
    issue: Schema.String,
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider validation failed in ${this.operation}: ${this.issue}`;
  }
}

/**
 * ProviderUnsupportedError - Requested provider is not implemented.
 */
export class ProviderUnsupportedError extends Schema.TaggedError<ProviderUnsupportedError>()(
  "ProviderUnsupportedError",
  {
    provider: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider '${this.provider}' is not implemented`;
  }
}

/**
 * ProviderInstanceNotFoundError - Lookup against the instance registry failed.
 *
 * Distinct from `ProviderUnsupportedError`: the driver is registered, but no
 * instance with the requested id has been bootstrapped — typically because
 * the persisted instance id refers to an instance the user removed from
 * settings, or because routing is asked for an instance before the registry
 * has finished its first reload.
 */
export class ProviderInstanceNotFoundError extends Schema.TaggedError<ProviderInstanceNotFoundError>()(
  "ProviderInstanceNotFoundError",
  {
    instanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No provider instance bound to id '${this.instanceId}'`;
  }
}

/**
 * ProviderDriverError - A driver `create` call failed before producing an
 * instance. Surfaced to the registry, which marks the offending entry as
 * an "unavailable" shadow snapshot rather than crashing the server.
 */
export class ProviderDriverError extends Schema.TaggedError<ProviderDriverError>()(
  "ProviderDriverError",
  {
    driver: Schema.String,
    instanceId: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider driver '${this.driver}' failed to create instance '${this.instanceId}': ${this.detail}`;
  }
}

/**
 * ProviderSessionNotFoundError - Provider-facing session not found.
 */
export class ProviderSessionNotFoundError extends Schema.TaggedError<ProviderSessionNotFoundError>()(
  "ProviderSessionNotFoundError",
  {
    threadId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Unknown provider thread: ${this.threadId}`;
  }
}

/**
 * ProviderSessionDirectoryPersistenceError - Session directory persistence failure.
 */
export class ProviderSessionDirectoryPersistenceError extends Schema.TaggedError<ProviderSessionDirectoryPersistenceError>()(
  "ProviderSessionDirectoryPersistenceError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider session directory persistence error in ${this.operation}: ${this.detail}`;
  }
}

/**
 * ProviderSetupError - A sign-in, sign-out or setup-check step failed. The
 * detail is written for the user and is the whole message.
 */
export class ProviderSetupError extends Schema.TaggedError<ProviderSetupError>()(
  "ProviderSetupError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const PROGRAM_NOT_STARTED =
  /\bfailed to spawn\b|\bspawn\b.*\bE[A-Z]{3,}\b|\bENOENT\b|\bEACCES\b|\bnot found on PATH\b|\bbinary not found\b/i;
const PROGRAM_STOPPED =
  /\b(?:exited (?:with (?:code|signal)|unexpectedly|before)|process exited)\b|protocol message|transport error/i;

/**
 * What a provider failure says to the user: what happened and what to do next,
 * without the error's own name, the thread id or the agent's raw output. Those
 * stay in the logs with the cause. Undefined for an error that isn't one of
 * these.
 */
export function describeProviderFailure(error: unknown): string | undefined {
  const tag = (error as { readonly _tag?: unknown } | null | undefined)?._tag;
  const agent = (provider: string) =>
    PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(provider)] ?? "The agent";
  switch (tag) {
    case "ProviderAdapterRequestError":
      return (error as ProviderAdapterRequestError).detail;
    case "ProviderAdapterValidationError":
    case "ProviderValidationError":
      return (error as ProviderAdapterValidationError | ProviderValidationError).issue;
    case "ProviderAdapterProcessError": {
      const { provider, detail } = error as ProviderAdapterProcessError;
      if (PROGRAM_NOT_STARTED.test(detail)) {
        return `Threadlines couldn't start ${agent(provider)}. Check it in Settings › Providers, then try again.`;
      }
      if (PROGRAM_STOPPED.test(detail)) {
        return `${agent(provider)} stopped while it was starting. Try again. If it keeps happening, check it in Settings › Providers.`;
      }
      return detail;
    }
    case "ProviderAdapterSessionNotFoundError":
    case "ProviderAdapterSessionClosedError":
      return `${agent((error as ProviderAdapterSessionClosedError).provider)}'s session has ended. Try again to start a new one.`;
    case "ProviderSessionNotFoundError":
      return "The agent's session has ended. Try again to start a new one.";
    case "ProviderInstanceNotFoundError":
      return "This agent is no longer set up. Pick another one, or add it again in Settings › Providers.";
    case "ProviderUnsupportedError":
      return "This version of Threadlines can't run this agent. Pick another one.";
    case "ProviderSessionDirectoryPersistenceError":
      return "Threadlines couldn't save the agent's session. Try again.";
  }
  return undefined;
}

export type ProviderAdapterError =
  | ProviderAdapterValidationError
  | ProviderAdapterSessionNotFoundError
  | ProviderAdapterSessionClosedError
  | ProviderAdapterRequestError
  | ProviderAdapterProcessError;

export type ProviderServiceError =
  | ProviderValidationError
  | ProviderUnsupportedError
  | ProviderInstanceNotFoundError
  | ProviderSessionNotFoundError
  | ProviderSessionDirectoryPersistenceError
  | ProviderAdapterError
  | CheckpointServiceError;

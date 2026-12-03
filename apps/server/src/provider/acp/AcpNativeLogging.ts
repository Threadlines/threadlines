import type { ProviderDriverKind, ThreadId } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import type * as EffectAcpProtocol from "effect-acp/protocol";

import type { EventNdjsonLogger } from "../Layers/EventNdjsonLogger.ts";
import type { AcpSessionRequestLogEvent, AcpSessionRuntimeOptions } from "./AcpSessionRuntime.ts";

const ACP_STREAM_FRAGMENT_SESSION_UPDATES = new Set<string>([
  "agent_message_chunk",
  "agent_thought_chunk",
]);

function isAcpStreamFragmentRecord(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as {
    readonly _tag?: unknown;
    readonly tag?: unknown;
    readonly method?: unknown;
    readonly params?: { readonly update?: { readonly sessionUpdate?: unknown } };
    readonly payload?: { readonly update?: { readonly sessionUpdate?: unknown } };
  };
  let sessionUpdate: unknown;
  if (record.method === "session/update") {
    sessionUpdate = record.params?.update?.sessionUpdate;
  } else if (record._tag === "Request" && record.tag === "session/update") {
    sessionUpdate = record.payload?.update?.sessionUpdate;
  } else {
    return false;
  }
  return (
    typeof sessionUpdate === "string" && ACP_STREAM_FRAGMENT_SESSION_UPDATES.has(sessionUpdate)
  );
}

const MAX_BUFFERED_RAW_LINE_CHARS = 2 * 1024 * 1024;

function isRawStreamFragmentLine(line: string): boolean {
  if (!line.includes('"agent_message_chunk"') && !line.includes('"agent_thought_chunk"')) {
    return false;
  }
  try {
    return isAcpStreamFragmentRecord(JSON.parse(line) as unknown);
  } catch {
    return false;
  }
}

function isAcpProtocolStreamFragment(event: EffectAcpProtocol.AcpProtocolLogEvent): boolean {
  if (event.direction !== "incoming") return false;
  const payload = event.payload;
  if (event.stage === "raw" && typeof payload === "string") {
    const lines = payload.split("\n");
    let sawLine = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      sawLine = true;
      if (!isRawStreamFragmentLine(line)) {
        return false;
      }
    }
    return sawLine;
  }
  if (event.stage === "decoded") {
    if (Array.isArray(payload)) {
      return payload.length > 0 && payload.every(isAcpStreamFragmentRecord);
    }
    return isAcpStreamFragmentRecord(payload);
  }
  return false;
}

function writeNativeAcpLog(input: {
  readonly nativeEventLogger: EventNdjsonLogger | undefined;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly kind: "request" | "protocol";
  readonly payload: unknown;
  readonly streamFragment?: boolean;
}): Effect.Effect<void, never> {
  if (
    !input.nativeEventLogger ||
    (input.streamFragment === true && input.nativeEventLogger.keepsStreamFragments === false)
  ) {
    return Effect.void;
  }
  const logger = input.nativeEventLogger;
  return Effect.gen(function* () {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    yield* logger.write(
      {
        observedAt,
        event: {
          id: yield* randomUUIDv4,
          kind: input.kind,
          provider: input.provider,
          createdAt: observedAt,
          threadId: input.threadId,
          payload: input.payload,
        },
      },
      input.threadId,
      input.streamFragment === true ? { streamFragment: true } : undefined,
    );
  });
}

import { ACP_MCP_BRIDGE_AUTH_ENV } from "./acpMcpStdioBridge.ts";

const BEARER_TOKEN = /Bearer\s+[^\s"\\]+/gu;
const SAFE_MCP_ENV_NAMES = new Set([
  "THREADLINES_MCP_URL",
  "THREADLINES_MCP_ELICITATION_URL",
  "MCP_REMOTE_CONFIG_DIR",
]);
const SENSITIVE_MCP_ARG_FLAGS = new Set([
  "--header",
  "--header-file",
  "--static-oauth-client-info",
]);

function redactMcpHeaderValue(value: string): string {
  return /^Bearer\s+\S+/iu.test(value.trim()) ? "Bearer [redacted]" : "[redacted]";
}

function redactMcpHeaderArgValue(raw: string): string {
  const colonIndex = raw.indexOf(":");
  return colonIndex > 0 ? `${raw.slice(0, colonIndex).trim()}: [redacted]` : "[redacted]";
}

function redactMcpServerEntry(entry: unknown): unknown {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return redactAcpLogCredentials(entry);
  }
  const record = entry as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  const ensureCopy = () => {
    if (next === undefined) next = { ...record };
    return next;
  };

  if (Array.isArray(record.headers)) {
    let headersCopy: Array<unknown> | undefined;
    for (let i = 0; i < record.headers.length; i += 1) {
      const header = record.headers[i];
      if (
        typeof header === "object" &&
        header !== null &&
        !Array.isArray(header) &&
        typeof (header as Record<string, unknown>).value === "string"
      ) {
        const h = header as Record<string, unknown>;
        const redactedVal = redactMcpHeaderValue(h.value as string);
        if (redactedVal !== h.value) {
          headersCopy ??= record.headers.slice(0, i);
          headersCopy.push({ ...h, value: redactedVal });
          continue;
        }
      }
      if (headersCopy !== undefined) headersCopy.push(redactAcpLogCredentials(header));
    }
    if (headersCopy !== undefined) {
      ensureCopy().headers = headersCopy;
    }
  }

  if (Array.isArray(record.env)) {
    let envCopy: Array<unknown> | undefined;
    for (let i = 0; i < record.env.length; i += 1) {
      const envItem = record.env[i];
      if (
        typeof envItem === "object" &&
        envItem !== null &&
        !Array.isArray(envItem) &&
        typeof (envItem as Record<string, unknown>).name === "string" &&
        typeof (envItem as Record<string, unknown>).value === "string"
      ) {
        const e = envItem as Record<string, unknown>;
        const name = e.name as string;
        const value = e.value as string;
        if (!SAFE_MCP_ENV_NAMES.has(name) && value !== "[redacted]") {
          envCopy ??= record.env.slice(0, i);
          envCopy.push({ ...e, value: "[redacted]" });
          continue;
        }
      }
      if (envCopy !== undefined) envCopy.push(redactAcpLogCredentials(envItem));
    }
    if (envCopy !== undefined) {
      ensureCopy().env = envCopy;
    }
  }

  if (Array.isArray(record.args)) {
    let argsCopy: Array<unknown> | undefined;
    for (let i = 0; i < record.args.length; i += 1) {
      const arg = record.args[i];
      if (typeof arg === "string") {
        const eqIdx = arg.indexOf("=");
        const flagPart = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx > 0 && SENSITIVE_MCP_ARG_FLAGS.has(flagPart)) {
          const valPart = arg.slice(eqIdx + 1);
          const redacted =
            flagPart === "--header"
              ? `${flagPart}=${redactMcpHeaderArgValue(valPart)}`
              : `${flagPart}=[redacted]`;
          if (redacted !== arg) {
            argsCopy ??= record.args.slice(0, i);
            argsCopy.push(redacted);
            continue;
          }
        } else if (SENSITIVE_MCP_ARG_FLAGS.has(arg) && i + 1 < record.args.length) {
          const nextArg = record.args[i + 1];
          if (typeof nextArg === "string") {
            const redactedNext =
              arg === "--header" ? redactMcpHeaderArgValue(nextArg) : "[redacted]";
            if (redactedNext !== nextArg) {
              argsCopy ??= record.args.slice(0, i);
              argsCopy.push(arg, redactedNext);
              i += 1;
              continue;
            }
          }
        } else if (arg.includes("Bearer")) {
          const redacted = arg.replace(BEARER_TOKEN, "Bearer [redacted]");
          if (redacted !== arg) {
            argsCopy ??= record.args.slice(0, i);
            argsCopy.push(redacted);
            continue;
          }
        }
      }
      if (argsCopy !== undefined) argsCopy.push(arg);
    }
    if (argsCopy !== undefined) {
      ensureCopy().args = argsCopy;
    }
  }

  return next ?? entry;
}

function redactRawStringCredentials(value: string): string {
  if (value.includes('"mcpServers"')) {
    const lines = value.split("\n");
    let changed = false;
    const out = lines.map((line) => {
      if (!line.includes('"mcpServers"')) {
        return line.includes("Bearer") ? line.replace(BEARER_TOKEN, "Bearer [redacted]") : line;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        const redacted = redactAcpLogCredentials(parsed);
        if (redacted !== parsed) {
          changed = true;
          return JSON.stringify(redacted);
        }
        return line;
      } catch {
        const fallback = line.includes("Bearer")
          ? line.replace(BEARER_TOKEN, "Bearer [redacted]")
          : line;
        if (fallback !== line) changed = true;
        return fallback;
      }
    });
    if (changed) return out.join("\n");
  }
  return value.includes("Bearer") ? value.replace(BEARER_TOKEN, "Bearer [redacted]") : value;
}

/**
 * session/new, session/load, and session/resume carry Threadlines' MCP servers
 * (with a bearer credential) and any opt-in user MCP servers (with custom HTTP
 * headers, stdio env vars, or mcp-remote flags). Provider logs keep header and
 * env names, never secret values.
 */
export function redactAcpLogCredentials(value: unknown): unknown {
  if (typeof value === "string") {
    return redactRawStringCredentials(value);
  }
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const redacted = redactAcpLogCredentials(entry);
      if (redacted !== entry) {
        next ??= value.slice(0, index);
      }
      if (next !== undefined) {
        next.push(redacted);
      }
    }
    return next ?? value;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (
      typeof record.name === "string" &&
      record.name === ACP_MCP_BRIDGE_AUTH_ENV &&
      typeof record.value === "string"
    ) {
      return { ...record, value: "[redacted]" };
    }
    const keys = Object.keys(record);
    let result: Record<string, unknown> | undefined;
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const entry = record[key];
      let redacted: unknown;
      if (key === "mcpServers" && Array.isArray(entry)) {
        let serversCopy: Array<unknown> | undefined;
        for (let i = 0; i < entry.length; i += 1) {
          const s = entry[i];
          const r = redactMcpServerEntry(s);
          if (r !== s) {
            serversCopy ??= entry.slice(0, i);
          }
          if (serversCopy !== undefined) {
            serversCopy.push(r);
          }
        }
        redacted = serversCopy ?? entry;
      } else {
        redacted = redactAcpLogCredentials(entry);
      }
      if (redacted !== entry) {
        if (result === undefined) {
          result = {};
          for (let prev = 0; prev < index; prev += 1) {
            const prevKey = keys[prev]!;
            result[prevKey] = record[prevKey];
          }
        }
      }
      if (result !== undefined) {
        result[key] = redacted;
      }
    }
    return result ?? value;
  }
  return value;
}

function formatRequestLogPayload(event: AcpSessionRequestLogEvent) {
  return {
    method: event.method,
    status: event.status,
    request: redactAcpLogCredentials(event.payload),
    ...(event.result !== undefined ? { result: event.result } : {}),
    ...(event.cause !== undefined ? { cause: Cause.pretty(event.cause) } : {}),
  };
}

export function makeAcpNativeLoggers(input: {
  readonly nativeEventLogger: EventNdjsonLogger | undefined;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
}): Pick<AcpSessionRuntimeOptions, "requestLogger" | "protocolLogging"> {
  if (!input.nativeEventLogger) {
    return {};
  }
  const nativeEventLogger = input.nativeEventLogger;
  const dropFragments = nativeEventLogger.keepsStreamFragments === false;
  let rawIncomingRemainder = "";
  return {
    requestLogger: (event) =>
      writeNativeAcpLog({
        nativeEventLogger,
        provider: input.provider,
        threadId: input.threadId,
        kind: "request",
        payload: formatRequestLogPayload(event),
      }),
    protocolLogging: {
      logIncoming: true,
      logOutgoing: true,
      logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) => {
        if (dropFragments && event.direction === "incoming") {
          if (event.stage === "raw" && typeof event.payload === "string") {
            const combined = rawIncomingRemainder + event.payload;
            const newlineIndex = combined.lastIndexOf("\n");
            if (newlineIndex === -1) {
              if (combined.length > MAX_BUFFERED_RAW_LINE_CHARS) {
                rawIncomingRemainder = "";
                return writeNativeAcpLog({
                  nativeEventLogger,
                  provider: input.provider,
                  threadId: input.threadId,
                  kind: "protocol",
                  payload: { ...event, payload: combined },
                });
              }
              rawIncomingRemainder = combined;
              return Effect.void;
            }
            const complete = combined.slice(0, newlineIndex + 1);
            rawIncomingRemainder = combined.slice(newlineIndex + 1);
            const keptLines: Array<string> = [];
            for (const rawLine of complete.split("\n")) {
              const line = rawLine.trim();
              if (line.length === 0) continue;
              if (!isRawStreamFragmentLine(line)) {
                keptLines.push(rawLine);
              }
            }
            if (keptLines.length === 0) {
              return Effect.void;
            }
            return writeNativeAcpLog({
              nativeEventLogger,
              provider: input.provider,
              threadId: input.threadId,
              kind: "protocol",
              payload: { ...event, payload: `${keptLines.join("\n")}\n` },
            });
          }
          if (event.stage === "decoded") {
            if (Array.isArray(event.payload)) {
              const kept = event.payload.filter((item) => !isAcpStreamFragmentRecord(item));
              if (kept.length === 0) {
                return Effect.void;
              }
              return writeNativeAcpLog({
                nativeEventLogger,
                provider: input.provider,
                threadId: input.threadId,
                kind: "protocol",
                payload: kept.length === event.payload.length ? event : { ...event, payload: kept },
              });
            }
            if (isAcpStreamFragmentRecord(event.payload)) {
              return Effect.void;
            }
          }
        }
        const streamFragment = isAcpProtocolStreamFragment(event);
        if (streamFragment && dropFragments) {
          return Effect.void;
        }
        return writeNativeAcpLog({
          nativeEventLogger,
          provider: input.provider,
          threadId: input.threadId,
          kind: "protocol",
          // Only what Threadlines sends can carry its credential.
          payload:
            event.direction === "outgoing"
              ? { ...event, payload: redactAcpLogCredentials(event.payload) }
              : event,
          streamFragment,
        });
      },
    } satisfies NonNullable<AcpSessionRuntimeOptions["protocolLogging"]>,
  };
}

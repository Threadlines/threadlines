/**
 * Server-side translation from the closed `PreviewRemoteCommandAction` schema to
 * a clean `PreviewAutomationBroker.invoke` operation + input object.
 *
 * Every branch constructs a fresh plain JSON object containing only explicitly
 * allowlisted fields so remote web/phone clients cannot smuggle extra keys,
 * internal target shapes, `evaluate`, `upload`, `dialog`, or non-HTTP schemes.
 */

import {
  PreviewAutomationExecutionError,
  type PreviewAutomationOperation,
  type PreviewRemoteCommandAction,
} from "@threadlines/contracts";
import type * as Schema from "effect/Schema";

export interface MappedPreviewRemoteCommand {
  readonly operation: PreviewAutomationOperation;
  readonly input: Schema.Json;
}

const MAX_REMOTE_TEXT_CHARS = 4_000;
const MAX_REMOTE_KEY_CHARS = 40;
const MAX_REMOTE_DIAGNOSTIC_LIMIT = 100;

function validateHttpUrl(raw: string, operation: PreviewAutomationOperation): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PreviewAutomationExecutionError({
      operation,
      detail: "URL must be a valid http or https address.",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PreviewAutomationExecutionError({
      operation,
      detail: `Unsupported URL scheme: ${parsed.protocol}`,
    });
  }
  return parsed.toString();
}

function clampCoord(value: number): number {
  return Math.max(-20_000, Math.min(20_000, Math.round(value * 100) / 100));
}

function clampLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.max(1, Math.min(MAX_REMOTE_DIAGNOSTIC_LIMIT, Math.floor(value)));
}

export function mapPreviewRemoteCommand(
  command: PreviewRemoteCommandAction,
): MappedPreviewRemoteCommand {
  switch (command._tag) {
    case "tabs":
      return { operation: "tabs", input: {} };
    case "openTab":
      return {
        operation: "openTab",
        input: {
          ...(command.url !== undefined ? { url: validateHttpUrl(command.url, "openTab") } : {}),
          ...(command.background !== undefined ? { background: command.background } : {}),
        },
      };
    case "closeTab":
      return {
        operation: "closeTab",
        input: command.tabId !== undefined ? { tabId: command.tabId } : {},
      };
    case "selectTab":
      return {
        operation: "selectTab",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          ...(command.index !== undefined ? { index: Math.max(0, Math.floor(command.index)) } : {}),
          ...(command.background !== undefined ? { background: command.background } : {}),
        },
      };
    case "status":
      return {
        operation: "status",
        input: command.tabId !== undefined ? { tabId: command.tabId } : {},
      };
    case "navigate":
      return {
        operation: "navigate",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          url: validateHttpUrl(command.url, "navigate"),
        },
      };
    case "history":
      return {
        operation: "history",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          action: command.action,
          ...(command.ignoreCache !== undefined ? { ignoreCache: command.ignoreCache } : {}),
        },
      };
    case "click":
      return {
        operation: "click",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          target: { point: { x: clampCoord(command.x), y: clampCoord(command.y) } },
          ...(command.doubleClick !== undefined ? { doubleClick: command.doubleClick } : {}),
        },
      };
    case "scroll":
      return {
        operation: "scroll",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          ...(command.deltaX !== undefined ? { deltaX: clampCoord(command.deltaX) } : {}),
          ...(command.deltaY !== undefined ? { deltaY: clampCoord(command.deltaY) } : {}),
        },
      };
    case "type": {
      if (command.text.length > MAX_REMOTE_TEXT_CHARS) {
        throw new PreviewAutomationExecutionError({
          operation: "type",
          detail: `Text exceeds the ${MAX_REMOTE_TEXT_CHARS} character limit.`,
        });
      }
      return {
        operation: "type",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          target: { point: { x: clampCoord(command.x), y: clampCoord(command.y) } },
          text: command.text,
          ...(command.clear !== undefined ? { clear: command.clear } : {}),
          ...(command.submit !== undefined ? { submit: command.submit } : {}),
        },
      };
    }
    case "press": {
      const key = command.key.trim();
      if (key === "" || key.length > MAX_REMOTE_KEY_CHARS) {
        throw new PreviewAutomationExecutionError({
          operation: "press",
          detail: "Invalid key name.",
        });
      }
      return {
        operation: "press",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          key,
          ...(command.modifiers !== undefined && command.modifiers.length > 0
            ? { modifiers: [...command.modifiers] }
            : {}),
        },
      };
    }
    case "screenshot":
      return {
        operation: "screenshot",
        input: command.tabId !== undefined ? { tabId: command.tabId } : {},
      };
    case "resize":
      return {
        operation: "resize",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          width:
            command.width === null
              ? null
              : Math.max(100, Math.min(4096, Math.round(command.width))),
          height:
            command.height === null
              ? null
              : Math.max(100, Math.min(4096, Math.round(command.height))),
          ...(command.mobile !== undefined ? { mobile: command.mobile } : {}),
        },
      };
    case "console": {
      const limit = clampLimit(command.limit);
      return {
        operation: "console",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          ...(command.level !== undefined ? { level: command.level } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case "network": {
      const limit = clampLimit(command.limit);
      return {
        operation: "network",
        input: {
          ...(command.tabId !== undefined ? { tabId: command.tabId } : {}),
          ...(command.filter !== undefined ? { filter: command.filter.slice(0, 200) } : {}),
          ...(command.failedOnly !== undefined ? { failedOnly: command.failedOnly } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
  }
}

/**
 * Every browser tool is the same two lines: find out which thread asked, and
 * hand the operation to the broker.
 *
 * That is the whole point of the split. The tools decide what the agent may ask
 * for and how it is described; the broker decides how a request reaches a page
 * and what happens when it cannot. Neither needs to know the other's problems,
 * and the handlers in between are thin enough to read in one go.
 */
import * as Effect from "effect/Effect";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "./browserTools.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { outsideBrowserDetail } from "./outsideToolLimit.ts";
import { requestService } from "./requestService.ts";
import { PreviewAutomationBroker } from "../preview/PreviewAutomationBroker.ts";
import {
  type PreviewAutomationError,
  PreviewAutomationExecutionError,
  type PreviewAutomationOperation,
} from "@threadlines/contracts";

const TARGET_KEYS = ["ref", "locator", "selector", "text", "point"] as const;

const TARGET_FIELDS_BY_OPERATION: Partial<
  Record<PreviewAutomationOperation, ReadonlyArray<"target" | "from" | "to">>
> = {
  click: ["target"],
  move: ["target"],
  drag: ["from", "to"],
  type: ["target"],
  scroll: ["target"],
  waitFor: ["target"],
};

function validateBrowserTargets(
  operation: PreviewAutomationOperation,
  input: unknown,
): string | null {
  const fields = TARGET_FIELDS_BY_OPERATION[operation];
  if (!fields || typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const field of fields) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== "object" || value === null) {
      return `${field} must specify exactly one of ref, locator, selector, text, or point.`;
    }
    const targetRecord = value as Record<string, unknown>;
    const present = TARGET_KEYS.filter((key) => targetRecord[key] !== undefined);
    if (present.length !== 1) {
      return `${field} must specify exactly one of ref, locator, selector, text, or point (got ${present.length === 0 ? "none" : present.join(", ")}).`;
    }
  }
  return null;
}

/**
 * The broker is the server's, taken once when the handlers are built; only the
 * caller comes with each request (`requestService`). The broker answers with
 * whatever the page sent; each tool's success schema checks it on the way out,
 * so only the success type is cast here.
 */
const forwarder = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker;
  return (operation: PreviewAutomationOperation) =>
    (input: unknown): Effect.Effect<never, PreviewAutomationError> =>
      Effect.gen(function* () {
        const { threadId, agentId, outsideLimit } = yield* requestService(McpInvocationContext);
        // Its sign-ins and private addresses aren't an outside connection's to use.
        if (outsideLimit !== undefined) {
          return yield* new PreviewAutomationExecutionError({
            operation,
            detail: outsideBrowserDetail(outsideLimit),
          });
        }
        const targetProblem = validateBrowserTargets(operation, input);
        if (targetProblem !== null) {
          return yield* new PreviewAutomationExecutionError({
            operation,
            detail: targetProblem,
          });
        }
        return yield* broker.invoke({ threadId, agentId, operation, input });
      }) as Effect.Effect<never, PreviewAutomationError>;
});

export const BrowserToolkitHandlersLive = BrowserStandardToolkit.toLayer(
  Effect.map(forwarder, (forward) => ({
    browser_snapshot: forward("snapshot"),
    browser_status: forward("status"),
    browser_tabs: forward("tabs"),
    browser_open_tab: forward("openTab"),
    browser_close_tab: forward("closeTab"),
    browser_select_tab: forward("selectTab"),
    browser_navigate: forward("navigate"),
    browser_click: forward("click"),
    browser_move: forward("move"),
    browser_drag: forward("drag"),
    browser_type: forward("type"),
    browser_press: forward("press"),
    browser_scroll: forward("scroll"),
    browser_wait_for: forward("waitFor"),
    browser_evaluate: forward("evaluate"),
    browser_resize: forward("resize"),
    browser_set_appearance: forward("setAppearance"),
    browser_dialog: forward("dialog"),
  })),
);

/** The screenshot's handler, built separately so the manual registration in
 *  McpHttpServer can wrap its result in an image block. */
export const BrowserScreenshotHandlersLive = BrowserScreenshotToolkit.toLayer(
  Effect.map(forwarder, (forward) => ({ browser_screenshot: forward("screenshot") })),
);

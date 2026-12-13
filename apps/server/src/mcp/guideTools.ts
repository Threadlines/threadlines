/**
 * `app_guide`: agents' guide to Threadlines itself (docs/design/app-guide.md).
 * Served on the room endpoint; every local thread's own agent gets it, even
 * with rooms and agent-started threads off (then it is the only room tool),
 * so "why can't you start threads?" can still be answered. Read-only.
 *
 * Agents without instructions (ACP) learn when to use it from the
 * description alone, so the description carries the rules.
 */
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { DEFERRED_TOOL_CALL_NAME, DEFERRED_TOOL_HELP_NAME } from "./deferredToolDispatch.ts";
import {
  GUIDE_TOOL_NAME,
  SECRET_REQUEST_TOOL_NAME,
  SETTINGS_CHANGE_TOOL_NAME,
} from "./roomToolAccess.ts";
import { loadedUpFront } from "./toolLoading.ts";

export const AppGuideResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "no_match", "refused"]),
  /** Markdown: places with their links, current values and topic text. */
  answer: Schema.String,
});
export type AppGuideResult = typeof AppGuideResult.Type;

export const AppGuideTool = loadedUpFront(
  Tool.make(GUIDE_TOOL_NAME, {
    description:
      "Guide to Threadlines itself (settings, pages, features, worktrees, rooms, Fleet, schedules, browser panel, why a tool said no). Call before answering Threadlines questions from memory. See topic `reply-buttons` for custom follow-up suggestions. Pass `query` (plain words), `topic` (topic id), or neither to list topics. Include returned markdown links in your reply; only settings marked agent-changeable can use settings_change.",
    parameters: Schema.Struct({
      query: Schema.optionalKey(Schema.String.annotate({ description: "Plain-word query." })),
      topic: Schema.optionalKey(
        Schema.String.annotate({ description: "Topic id from the guide list." }),
      ),
    }),
    success: AppGuideResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(Tool.Title, "Threadlines guide"),
);

export const GuideToolkit = Toolkit.make(AppGuideTool);

/**
 * The one sentence a thread's own runtime gets with the room tools: questions
 * about Threadlines are answered from the guide, and places are linked. Never
 * for a side runtime.
 */
export function buildGuideInstructions(input: {
  /** What precedes the tool's name for this provider. */
  readonly toolPrefix: string;
  /** True when `settings_change` lives behind `tool_help` and `tool_call` on the room endpoint. */
  readonly compactDeferredTools?: boolean;
}): string {
  const settingsChangeSentence =
    input.compactDeferredTools === true
      ? `To change a setting the user asks for, inspect and call \`${SETTINGS_CHANGE_TOOL_NAME}\` via \`${input.toolPrefix}${DEFERRED_TOOL_HELP_NAME}\` and \`${input.toolPrefix}${DEFERRED_TOOL_CALL_NAME}\`; they accept it on a card.`
      : `To change a setting the user asks for, call \`${input.toolPrefix}${SETTINGS_CHANGE_TOOL_NAME}\`; they accept it on a card.`;
  return `<threadlines_guide>\nYou run inside Threadlines, the app the user drives you from. Questions about it (its threads, settings, linked computers, what you can or can't do here and why) are answered by \`${input.toolPrefix}${GUIDE_TOOL_NAME}\`, which knows this computer's actual settings; your memory and the web don't. Call it directly, before answering, and link the places it names with the links it gives. ${settingsChangeSentence} When you need an API key, token or password from the user, call \`${input.toolPrefix}${SECRET_REQUEST_TOOL_NAME}\`. Never ask them to paste one into chat.\n</threadlines_guide>`;
}

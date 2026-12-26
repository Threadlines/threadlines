/**
 * Which timeline rows find in chat searches, and the text each one shows.
 *
 * The conversation only: the user's messages, the agents' messages and
 * answers, invites, and proposed plans. Work steps, agent receipts, pages,
 * fork notes and status lines are not searched, and neither is a row that
 * only says where an answer already in the chat was sent (a reply echo, a
 * side answer's delivery line). Each row's text follows the component that
 * draws it (TimelineRowContent), so what is counted is what is on screen.
 */

import { deriveDisplayedUserMessageState } from "../../../lib/terminalContext";
import type { InlineSkill } from "../../../lib/inlineMarkdownTokens";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "../../../proposedPlan";
import { questionReplyTexts } from "../../../questionReply";
import type { ChatMessage } from "../../../types";
import { type MessagesTimelineRow, timelineMessageView } from "../MessagesTimeline.logic";
import { sideLive, sideResult } from "../sideAnswers";
import { findableMarkdownBlocks, findableUserMessageBlocks } from "./chatFindText";

/** What the timeline draws rows with, beyond the rows themselves. */
export interface ChatFindRowContext {
  readonly cwd: string | undefined;
  readonly skills: ReadonlyArray<InlineSkill>;
  /** The timeline sits in a thread, so Codex inline visualizations render. */
  readonly visualizations: boolean;
  readonly sideAnswerRequests: { has(requestId: NonNullable<ChatMessage["requestId"]>): boolean };
  readonly allowedPullRequestHosts?: ReadonlySet<string> | undefined;
  readonly allowedGitLabHosts?: ReadonlySet<string> | undefined;
  readonly allowedBitbucketHosts?: ReadonlySet<string> | undefined;
  readonly allowedAzureDevOpsHosts?: ReadonlySet<string> | undefined;
  readonly allowedGiteaHosts?: ReadonlySet<string> | undefined;
}

const blocksCache = new WeakMap<object, { readonly key: string; readonly blocks: string[] }>();

function cached(source: object, key: string, build: () => string[]): string[] {
  const hit = blocksCache.get(source);
  if (hit?.key === key) return hit.blocks;
  const blocks = build();
  blocksCache.set(source, { key, blocks });
  return blocks;
}

function skillsKey(skills: ReadonlyArray<InlineSkill>): string {
  return skills.map((skill) => `${skill.name}\u0001${skill.displayName ?? ""}`).join("\u0002");
}

function messageBlocks(
  row: Extract<MessagesTimelineRow, { kind: "message" }>,
  context: ChatFindRowContext,
  contextKey: string,
): string[] | null {
  const { message } = row;
  const view = timelineMessageView(message, context.sideAnswerRequests);
  switch (view) {
    case null:
    case "side-answer-reply":
      return null;
    case "assistant": {
      const text = message.text || (message.streaming ? "" : "(empty response)");
      const streaming = Boolean(message.streaming);
      return cached(message, `${view}|${streaming}|${contextKey}`, () =>
        findableMarkdownBlocks({
          text,
          cwd: context.cwd,
          skills: context.skills,
          isStreaming: streaming,
          visualizations: context.visualizations,
          allowedPullRequestHosts: context.allowedPullRequestHosts,
          allowedGitLabHosts: context.allowedGitLabHosts,
          allowedBitbucketHosts: context.allowedBitbucketHosts,
          allowedAzureDevOpsHosts: context.allowedAzureDevOpsHosts,
          allowedGiteaHosts: context.allowedGiteaHosts,
        }),
      );
    }
    case "user":
      return cached(message, `${view}|${contextKey}`, () => {
        const reply = message.questionReply;
        const displayed = deriveDisplayedUserMessageState(
          reply ? (reply.chatReply ?? "") : message.text,
          { hasAttachments: (message.attachments?.length ?? 0) > 0 },
        );
        return [
          ...(reply ? questionReplyTexts(reply) : []).flatMap((text) =>
            findableUserMessageBlocks({ text, terminalContexts: [], skills: context.skills }),
          ),
          ...findableUserMessageBlocks({
            text: displayed.visibleText,
            terminalContexts: displayed.contexts,
            skills: context.skills,
          }),
        ];
      });
    case "agent-message":
      // A hand-off's reply that repeats the answer above it shows one line.
      if (row.agentLine?.echoesAnswer) return null;
      // A question on the side is one step of plain text.
      if (message.sideTurnId !== undefined) return [message.text.trim()];
      // Markdown, its file links read against this thread's checkout; all of
      // it, folded or not.
      return cached(message, `${view}|${contextKey}`, () =>
        findableMarkdownBlocks({
          text: message.text,
          cwd: context.cwd,
          skills: context.skills,
          isStreaming: false,
          visualizations: false,
          allowedPullRequestHosts: context.allowedPullRequestHosts,
          allowedGitLabHosts: context.allowedGitLabHosts,
          allowedBitbucketHosts: context.allowedBitbucketHosts,
          allowedAzureDevOpsHosts: context.allowedAzureDevOpsHosts,
          allowedGiteaHosts: context.allowedGiteaHosts,
        }),
      );
    case "outside-message":
    case "threadlines-message":
    case "restart":
      // Markdown, its file links read against this thread's checkout, like
      // the user's own prompt would be; all of it, folded or not.
      return cached(message, `${view}|${contextKey}`, () =>
        findableMarkdownBlocks({
          text: message.text,
          cwd: context.cwd,
          skills: context.skills,
          isStreaming: false,
          visualizations: false,
          allowedPullRequestHosts: context.allowedPullRequestHosts,
          allowedGitLabHosts: context.allowedGitLabHosts,
          allowedBitbucketHosts: context.allowedBitbucketHosts,
          allowedAzureDevOpsHosts: context.allowedAzureDevOpsHosts,
          allowedGiteaHosts: context.allowedGiteaHosts,
        }),
      );
    case "thread-message":
      // Markdown written in another thread's checkout: no file links here.
      return cached(message, `${view}|${contextKey}`, () =>
        findableMarkdownBlocks({
          text: message.text,
          cwd: undefined,
          skills: context.skills,
          isStreaming: false,
          visualizations: false,
          allowedPullRequestHosts: context.allowedPullRequestHosts,
          allowedGitLabHosts: context.allowedGitLabHosts,
          allowedBitbucketHosts: context.allowedBitbucketHosts,
          allowedAzureDevOpsHosts: context.allowedAzureDevOpsHosts,
          allowedGiteaHosts: context.allowedGiteaHosts,
        }),
      );
    case "invite": {
      const reason = message.invite?.reason ?? "";
      return reason.trim().length > 0 ? [reason] : null;
    }
  }
}

/**
 * The context's part of every cache key: a row's text depends on these as
 * much as on its own words.
 */
export function chatFindContextKey(context: ChatFindRowContext): string {
  const hosts = context.allowedPullRequestHosts
    ? [...context.allowedPullRequestHosts].toSorted().join(",")
    : "";
  const gitlabHosts = context.allowedGitLabHosts
    ? [...context.allowedGitLabHosts].toSorted().join(",")
    : "";
  const bitbucketHosts = context.allowedBitbucketHosts
    ? [...context.allowedBitbucketHosts].toSorted().join(",")
    : "";
  const azureDevOpsHosts = context.allowedAzureDevOpsHosts
    ? [...context.allowedAzureDevOpsHosts].toSorted().join(",")
    : "";
  const giteaHosts = context.allowedGiteaHosts
    ? [...context.allowedGiteaHosts].toSorted().join(",")
    : "";
  return `${context.cwd ?? ""}|${context.visualizations}|${skillsKey(context.skills)}|${hosts}|${gitlabHosts}|${bitbucketHosts}|${azureDevOpsHosts}|${giteaHosts}`;
}

/**
 * The blocks a row shows to find, in reading order; null for a row find does
 * not search. Cached per message or plan, so a long chat parses each one once.
 */
export function findableRowBlocks(
  row: MessagesTimelineRow,
  context: ChatFindRowContext,
  contextKey: string = chatFindContextKey(context),
): string[] | null {
  if (row.kind === "message") {
    return messageBlocks(row, context, contextKey);
  }
  if (row.kind === "review-arrival") return landedRowBlocks(row);
  if (row.kind === "review-group") return [row.members[0]!.view.question.text];
  if (row.kind === "proposed-plan") {
    const { planMarkdown } = row.proposedPlan;
    return cached(row.proposedPlan, `plan|${contextKey}`, () => [
      proposedPlanTitle(planMarkdown) ?? "Proposed plan",
      ...findableMarkdownBlocks({
        text: stripDisplayedPlanMarkdown(planMarkdown),
        cwd: context.cwd,
        skills: [],
        isStreaming: false,
        visualizations: context.visualizations,
        allowedPullRequestHosts: context.allowedPullRequestHosts,
        allowedGitLabHosts: context.allowedGitLabHosts,
        allowedBitbucketHosts: context.allowedBitbucketHosts,
        allowedAzureDevOpsHosts: context.allowedAzureDevOpsHosts,
        allowedGiteaHosts: context.allowedGiteaHosts,
      }),
    ]);
  }
  return null;
}

/** Whether a row is one find could still have to parse (not yet cached). */
export function isFindableRowKind(row: MessagesTimelineRow): boolean {
  return (
    row.kind === "message" ||
    row.kind === "proposed-plan" ||
    row.kind === "review-group" ||
    (row.kind === "review-arrival" && landedRowBlocks(row) !== null)
  );
}

/**
 * A side exchange's row shows its result only when there is no answer to
 * show under it. A live one shows the step it is on.
 */
function landedRowBlocks(row: Extract<MessagesTimelineRow, { kind: "review-arrival" }>) {
  return row.view.answer || sideLive(row.view) ? null : [sideResult(row.view)];
}

import type { ThreadId, TurnId } from "@threadlines/contracts";
import { renderAgentPageMarkdown } from "@threadlines/shared/agentPageDocument";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

import { pageVersionPath, readPageVersion } from "../pages/PageStore.ts";
import { ProjectionThreadPageRepository } from "../persistence/Services/ProjectionThreadPages.ts";

const MAX_PAGES = 3;
const MAX_SOURCE_CHARS = 64_000;
const MAX_TEXT_CHARS = 360;
const IMAGE_URL = /data:image\/[^\s"')>]+/giu;
const SKIP = new Set([
  "head",
  "script",
  "style",
  "svg",
  "template",
  "noscript",
  "iframe",
  "code",
  "pre",
]);
const LABEL = /^(?:h[1-6]|label|button|summary|legend|figcaption|th|option)$/u;

function clean(text: string) {
  return text
    .replace(IMAGE_URL, "")
    .replace(/[<>\s\p{Cc}]+/gu, " ")
    .trim();
}

/** Read static labels without executing the page or sending markup to the sampler. */
export function pageSuggestionText(kind: "html" | "markdown", content: string): string {
  // Inline images can take up almost the entire page, including between two panels.
  const source = content.replace(IMAGE_URL, "").slice(0, MAX_SOURCE_CHARS);
  const document = parse(kind === "markdown" ? renderAgentPageMarkdown(source) : source);
  const labels = new Set<string>();
  const shortText = new Set<string>();
  const body = new Set<string>();
  function visit(node: DefaultTreeAdapterTypes.Node, label: boolean, depth: number) {
    if (depth > 64) return;
    if ("value" in node) {
      const text = clean(node.value);
      // Panels often use plain spans or divs for short captions.
      if (text) (label ? labels : text.length <= 32 ? shortText : body).add(text.slice(0, 80));
      return;
    }
    if ("tagName" in node) {
      if (SKIP.has(node.tagName)) return;
      for (const { name, value } of node.attrs) {
        if (
          name === "hidden" ||
          (name === "aria-hidden" && value === "true") ||
          (name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(value))
        )
          return;
      }
      label ||= LABEL.test(node.tagName);
      for (const { name, value } of node.attrs) {
        if (name === "aria-label" || name === "alt") {
          const text = clean(value);
          if (text) labels.add(text.slice(0, 80));
        }
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) visit(child, label, depth + 1);
    }
  }
  visit(document, false, 0);
  return [...new Set([...labels, ...shortText, ...body])].join(" | ").slice(0, MAX_TEXT_CHARS);
}

/** Only the published version for each turn has a projection row. Previews and failed calls never do. */
export const makeSuggestionPageReader = Effect.fn("makeSuggestionPageReader")(function* (
  pagesDir: string,
) {
  const rows = yield* Effect.serviceOption(ProjectionThreadPageRepository);
  return (sessionKey: ThreadId, turnIds: readonly TurnId[]) =>
    Effect.gen(function* () {
      const byTurn = new Map<TurnId, string>();
      const session = parseSessionKey(sessionKey);
      if (session.kind !== "main" || Option.isNone(rows) || !turnIds.length) return byTurn;
      const { threadId, participantId } = session;
      const pages = yield* rows.value
        .listByThreadId({ threadId })
        .pipe(Effect.orElseSucceed(() => []));
      const recent = pages
        .filter(
          (page) =>
            page.threadId === threadId &&
            page.participantId === participantId &&
            page.kind !== "theme" &&
            turnIds.includes(page.turnId),
        )
        .sort((a, b) => turnIds.lastIndexOf(a.turnId) - turnIds.lastIndexOf(b.turnId))
        .slice(-MAX_PAGES);
      for (const page of recent) {
        const { kind, turnId } = page;
        const path = pageVersionPath({ pagesDir, ...page });
        if (!path || kind === "theme") continue;
        const text = yield* readPageVersion(path).pipe(
          Effect.flatMap((content) => Effect.try(() => pageSuggestionText(kind, content))),
          Effect.orElseSucceed(() => ""),
        );
        const summary = [clean(page.title).slice(0, 100), text].filter(Boolean).join(" | ");
        const line = "Inline page shown to the user: " + JSON.stringify(summary);
        byTurn.set(turnId, [byTurn.get(turnId), line].filter(Boolean).join("\n"));
      }
      return byTurn;
    });
});

import type { OrchestrationAgentPage } from "@threadlines/contracts";
import { agentPageFrameHeight } from "@threadlines/shared/agentPages";

/** The id of the timeline row for a page as one turn left it. */
export const agentPageRowId = (page: Pick<OrchestrationAgentPage, "pageId" | "turnId">) =>
  `page:${page.pageId}:${page.turnId}`;

/** From the panel's top to the middle of its title line, where an agent's line
 *  bends into a paneled page (Markdown or theme) that opens an answer. */
export const AGENT_PAGE_TITLE_MIDDLE_PX = 20;

/** From a page row's top to where an agent's line bends into it. */
export const agentPageHookMiddlePx = (page: Pick<OrchestrationAgentPage, "kind">): number =>
  page.kind === "html" ? 14 : AGENT_PAGE_TITLE_MIDDLE_PX;

/** An agent page's panel around its frame (AgentPageRow): padding, and the
 *  title line above the frame with its margin. */
const AGENT_PAGE_PANEL_PX = { sides: 28, chrome: 50 } as const;

/** The guessed height of a page's row where its content is `contentWidth` pixels wide. */
export function estimateAgentPageRowHeight(
  row: { readonly page: OrchestrationAgentPage; readonly updated: boolean },
  contentWidth: number,
): number {
  if (row.page.kind === "html") {
    // Borderless HTML sits straight on the canvas with an 8px gutter each side
    // compensated by -mx-2, plus a 1-line note only when updated or shared.
    const captionPx = row.updated || row.page.shareUrl !== undefined ? 22 : 0;
    return captionPx + agentPageFrameHeight(row.page, Math.max(80, contentWidth + 16));
  }
  // Markdown and theme rows keep their quiet panel and title line.
  return (
    AGENT_PAGE_PANEL_PX.chrome +
    agentPageFrameHeight(row.page, Math.max(80, contentWidth - AGENT_PAGE_PANEL_PX.sides))
  );
}

# Multi-level child thread nesting (Stage 2, unbuilt)

Status: Part 1 (no per-message limits) and Part 2 Stage 1 (reports, access ceilings, cascading Stop, tab-row Stop button, dormant check-backs) shipped on `main`. This note preserves only the unbuilt Stage 2 nesting plan until it ships.

## Remaining build steps (Stage 2)

Nothing in steps 6 and 7 is user-reachable until step 8 removes the depth refusals.

6. **Subtree walk and cascades.**
   - Add `attachedDescendantsOf` (tree order, nesting levels, cycle-safe on bad data) in `packages/shared/src/childThreads.ts`.
   - Extend Stop, `thread.children.stop`, `thread_stop`, archive, unarchive, delete (`alsoDelete`), revert, and wrap to walk the full attached subtree.
   - Allow `putBack` at any depth for a thread with children of its own; refuse `putBack` when a thread has children on another computer.
   - Refuse moving a nested family (`R`, `M`, or `G`) in `threadMoveDecisions.ts` (a single leaf sibling may still move alone).
   - Inherit `passCeiling` block and linked-computer fence across descendants.
   - Keep nested trees single-computer (refuse remote-computer `thread_start` from an attached child).
7. **Web UI for nested families.**
   - Add `familyRootKeyOf` and multi-level tree rendering (levels, subtree counts/dots, collapsed set, wrapped middle thread with live descendant, auto-wrap guard while descendants work) in `Sidebar.logic.ts` and `InboxRows.browser.tsx` / `ChatView.sidebar.browser.tsx`.
   - Update `familyTabs.logic.ts` (`attachedDescendantsOf`, levels, Stop button count) and `threadMenu.logic.ts` / delete & move & quit dialogs to match the sidebar subtree.
8. **Turn nesting on (final commit).**
   - Remove `DEPTH_REFUSAL` in `packages/shared/src/childThreads.ts`, `apps/server/src/orchestration/decider.ts`, and `apps/server/src/mcp/threadToolHandlers.ts`.
   - Update agent preambles, tool descriptions, and `apps/server/src/guide/topics.ts`.
   - Verify with a live throwaway-stack 3-level run (root -> child -> grandchild report propagation and cascading Stop, including a Codex child for queued reports).

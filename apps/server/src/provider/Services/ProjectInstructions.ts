/**
 * ProjectInstructions: the project's text a provider session starts with.
 * `ProviderService` asks
 * it at every adapter start, recovery included, so a session gets the
 * project as it is when it starts, whoever started it.
 */
import type { RuntimeMode, ThreadId } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { WorktreeAgentSetup } from "../../worktreePorts/WorktreePorts.ts";

export interface ProjectInstructionsShape {
  /**
   * The text for the session `sessionKey` (a thread's, a room agent's, or a
   * side answer's) about to start with `runtimeMode`. Undefined when there is
   * nothing to add: no brief, a General Chat, a side answer, or a thread an
   * agent outside this computer's trust answers to (the link fence, an outside
   * agent's thread). Never fails: a lookup that can't be read adds nothing.
   */
  readonly forSession: (input: {
    readonly sessionKey: ThreadId;
    readonly runtimeMode: RuntimeMode;
    /** False when the session is starting without the room/app MCP server. */
    readonly canUseNoteTools?: boolean | undefined;
  }) => Effect.Effect<string | undefined>;
  /**
   * True when `sessionKey` belongs to a General Chat thread (so project-only
   * tool grants like `deviceTools` are never restored on recovery). Never fails.
   */
  readonly isGeneralChat?: (sessionKey: ThreadId) => Effect.Effect<boolean>;
  /**
   * The ports of the worktree at `cwd`, for the session `sessionKey` about to
   * start there. Null outside a worktree, and for a side answer, which starts
   * no servers. Never fails.
   */
  readonly worktreeSetup?: (input: {
    readonly sessionKey: ThreadId;
    readonly cwd: string;
  }) => Effect.Effect<WorktreeAgentSetup | null>;
}

export class ProjectInstructions extends Context.Service<
  ProjectInstructions,
  ProjectInstructionsShape
>()("threadlines/provider/Services/ProjectInstructions") {}

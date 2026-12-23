import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A folder someone has worked in with an agent outside Threadlines, read from
 * the history that agent keeps on this computer.
 */
export const RecentAgentFolder = Schema.Struct({
  path: TrimmedNonEmptyString,
  /** The agent last used there. */
  agent: Schema.Literals(["claudeAgent", "codex"]),
  lastUsedAt: IsoDateTime,
});
export type RecentAgentFolder = typeof RecentAgentFolder.Type;

export const RecentAgentFoldersResult = Schema.Struct({
  /** Newest first. */
  folders: Schema.Array(RecentAgentFolder),
});
export type RecentAgentFoldersResult = typeof RecentAgentFoldersResult.Type;

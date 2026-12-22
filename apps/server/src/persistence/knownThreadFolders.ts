import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";

/**
 * The folder name of every thread this database has a row for, with the ids
 * of the threads that aren't deleted. A deleted thread keeps its row, so its
 * folder is here too, with none.
 *
 * A cleanup of files kept per thread must stay inside these. The desktop app
 * sets a damaged database aside and starts an empty one, and the old database
 * still needs its files if it is ever repaired. To the new one they would all
 * look unused.
 */
export const knownThreadFolders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly threadId: string; readonly deletedAt: string | null }>`
    SELECT thread_id AS "threadId", deleted_at AS "deletedAt" FROM projection_threads
  `;
  const folders = new Map<string, string[]>();
  for (const { threadId, deletedAt } of rows) {
    const folder = toSafeThreadAttachmentSegment(threadId);
    if (folder === null) continue;
    const live = folders.get(folder) ?? [];
    if (deletedAt === null) live.push(threadId);
    folders.set(folder, live);
  }
  return folders as ReadonlyMap<string, ReadonlyArray<string>>;
});

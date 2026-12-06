import type { SourceControlProviderKind } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface PullRequestViewedFileKey {
  readonly provider: SourceControlProviderKind;
  readonly scopeKey: string;
  readonly number: number;
}

export interface PullRequestViewedFileRecord {
  readonly filePath: string;
  readonly patchDigest: string;
  readonly viewedAt: string;
}

export interface PullRequestViewedFilesStoreShape {
  readonly listForPullRequest: (
    key: PullRequestViewedFileKey,
  ) => Effect.Effect<ReadonlyMap<string, PullRequestViewedFileRecord>, never>;
  readonly setViewed: (
    input: PullRequestViewedFileKey & PullRequestViewedFileRecord,
  ) => Effect.Effect<void, never>;
  readonly clearViewed: (
    input: PullRequestViewedFileKey & { readonly filePath: string },
  ) => Effect.Effect<void, never>;
}

export class PullRequestViewedFilesStore extends Context.Service<
  PullRequestViewedFilesStore,
  PullRequestViewedFilesStoreShape
>()("threadlines/pullRequest/PullRequestViewedFilesStore") {}

/** In-memory store for isolated unit tests that do not mount SQLite. */
export function makeMemoryPullRequestViewedFilesStore(): PullRequestViewedFilesStoreShape {
  const byPullRequest = new Map<string, Map<string, PullRequestViewedFileRecord>>();
  const prKey = (key: PullRequestViewedFileKey) =>
    `${key.provider}|${key.scopeKey.toLowerCase()}|${key.number}`;

  return {
    listForPullRequest: (key) => Effect.sync(() => new Map(byPullRequest.get(prKey(key)) ?? [])),
    setViewed: (input) =>
      Effect.sync(() => {
        const key = prKey(input);
        const existing = byPullRequest.get(key) ?? new Map<string, PullRequestViewedFileRecord>();
        existing.set(input.filePath, {
          filePath: input.filePath,
          patchDigest: input.patchDigest,
          viewedAt: input.viewedAt,
        });
        byPullRequest.set(key, existing);
      }),
    clearViewed: (input) =>
      Effect.sync(() => {
        const key = prKey(input);
        const existing = byPullRequest.get(key);
        if (!existing) return;
        existing.delete(input.filePath);
        if (existing.size === 0) {
          byPullRequest.delete(key);
        }
      }),
  };
}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const listForPullRequest: PullRequestViewedFilesStoreShape["listForPullRequest"] = (key) =>
    sql<{
      readonly file_path: string;
      readonly patch_digest: string;
      readonly viewed_at: string;
    }>`
      SELECT file_path, patch_digest, viewed_at
      FROM pull_request_viewed_files
      WHERE provider = ${key.provider}
        AND scope_key = ${key.scopeKey.toLowerCase()}
        AND pull_request_number = ${key.number}
    `.pipe(
      Effect.map((rows) => {
        const map = new Map<string, PullRequestViewedFileRecord>();
        for (const row of rows) {
          map.set(row.file_path, {
            filePath: row.file_path,
            patchDigest: row.patch_digest,
            viewedAt: row.viewed_at,
          });
        }
        return map as ReadonlyMap<string, PullRequestViewedFileRecord>;
      }),
      Effect.catch(() => Effect.succeed(new Map<string, PullRequestViewedFileRecord>())),
    );

  const setViewed: PullRequestViewedFilesStoreShape["setViewed"] = (input) =>
    sql`
      INSERT INTO pull_request_viewed_files (
        provider,
        scope_key,
        pull_request_number,
        file_path,
        patch_digest,
        viewed_at
      )
      VALUES (
        ${input.provider},
        ${input.scopeKey.toLowerCase()},
        ${input.number},
        ${input.filePath},
        ${input.patchDigest},
        ${input.viewedAt}
      )
      ON CONFLICT (provider, scope_key, pull_request_number, file_path)
      DO UPDATE SET
        patch_digest = excluded.patch_digest,
        viewed_at = excluded.viewed_at
    `.pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const clearViewed: PullRequestViewedFilesStoreShape["clearViewed"] = (input) =>
    sql`
      DELETE FROM pull_request_viewed_files
      WHERE provider = ${input.provider}
        AND scope_key = ${input.scopeKey.toLowerCase()}
        AND pull_request_number = ${input.number}
        AND file_path = ${input.filePath}
    `.pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  return PullRequestViewedFilesStore.of({
    listForPullRequest,
    setViewed,
    clearViewed,
  });
});

export const layer = Layer.effect(PullRequestViewedFilesStore, make);

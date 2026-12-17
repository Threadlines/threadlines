import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalHostFromUrl } from "@threadlines/shared/sourceControl";

import type { PullRequestMergeQueueStatus } from "@threadlines/contracts";
import type { GitHubCliShape } from "./GitHubCli.ts";

// A removal only counts until the next admission. Avoid fetching check logs for list rows.
export const LIST_QUEUE_FIELDS = `isMergeQueueEnabled
  timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes { ... on RemovedFromMergeQueueEvent { reason } }
  }`;

export const listQueueFields = {
  isMergeQueueEnabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  timelineItems: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              reason: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  ),
};

const QueuePolicy = Schema.Struct(listQueueFields);

export function listMergeQueueStatus(
  node: typeof QueuePolicy.Type & {
    readonly isInMergeQueue?: boolean | null | undefined;
    readonly autoMergeRequest?: unknown;
  },
): PullRequestMergeQueueStatus | undefined {
  if (node.isInMergeQueue === true) return "queued";
  if (node.isMergeQueueEnabled !== true) {
    return node.isMergeQueueEnabled === false ? "disabled" : undefined;
  }
  if (
    node.autoMergeRequest == null &&
    node.timelineItems?.nodes.at(-1)?.reason?.toLowerCase() === "failed_checks"
  ) {
    return "failed";
  }
  return "enabled";
}

const query = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest { id isInMergeQueue autoMergeRequest { enabledAt } }
  }
}`;

const listQuery = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest { id isInMergeQueue autoMergeRequest { enabledAt } ${LIST_QUEUE_FIELDS} }
  }
}`;

const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      variables: Schema.Struct({ ids: Schema.Array(Schema.String) }),
    }),
  ),
);
const decodeResponse = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              ...listQueueFields,
              id: Schema.String,
              isInMergeQueue: Schema.Boolean,
              autoMergeRequest: Schema.NullOr(Schema.Struct({})),
            }),
          ),
        ),
      }),
    }),
  ),
);

/**
 * `gh pr list/view` omit queue membership. Read it in batches per host, together
 * with auto-merge so entering or leaving the queue uses one snapshot. A failed
 * lookup preserves the CLI result instead of hiding the pull requests.
 */
export function withGitHubMergeQueue<
  A extends {
    readonly id?: string;
    readonly url: string;
    readonly state?: string;
    readonly autoMergeEnabled?: boolean;
  },
>(
  execute: GitHubCliShape["execute"],
  cwd: string,
  rows: ReadonlyArray<A>,
  includeQueueStatus = false,
): Effect.Effect<ReadonlyArray<A>> {
  return Effect.gen(function* () {
    const byHost = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.id || row.state !== "open") continue;
      const host = canonicalHostFromUrl(row.url);
      if (!host) continue;
      const ids = byHost.get(host) ?? new Set<string>();
      ids.add(row.id);
      byHost.set(host, ids);
    }
    const statuses = new Map<
      string,
      { autoMergeEnabled: boolean; mergeQueueStatus?: PullRequestMergeQueueStatus }
    >();
    for (const [host, ids] of byHost) {
      const allIds = [...ids];
      for (let offset = 0; offset < allIds.length; offset += 100) {
        const nodes = yield* execute({
          cwd,
          host,
          args: ["api", "graphql", "--hostname", host, "--input", "-"],
          stdin: encodeRequest({
            query: includeQueueStatus ? listQuery : query,
            variables: { ids: allIds.slice(offset, offset + 100) },
          }),
        }).pipe(
          Effect.tap((output) =>
            Effect.annotateCurrentSpan({ responseBytes: Buffer.byteLength(output.stdout) }),
          ),
          Effect.withSpan("GitHub.mergeQueueLookup", {
            attributes: { count: Math.min(100, allIds.length - offset) },
          }),
          Effect.flatMap((output) => decodeResponse(output.stdout)),
          Effect.map((response) => response.data.nodes),
          Effect.catch(() => Effect.succeed([])),
        );
        for (const node of nodes) {
          if (!node) continue;
          const mergeQueueStatus = includeQueueStatus ? listMergeQueueStatus(node) : undefined;
          statuses.set(`${host}/${node.id}`, {
            autoMergeEnabled: node.isInMergeQueue || node.autoMergeRequest !== null,
            ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
          });
        }
      }
    }
    return rows.map((row) => {
      if (!row.id || row.state !== "open") return row;
      const status = statuses.get(`${canonicalHostFromUrl(row.url)}/${row.id}`);
      return status === undefined ? row : { ...row, ...status };
    });
  });
}

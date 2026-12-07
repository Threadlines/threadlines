import * as Effect from "effect/Effect";

import type { IssueSort } from "@threadlines/contracts";

export interface SortableIssueIdentity {
  readonly provider: string;
  readonly host: string;
  readonly container: string;
  readonly number: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function canonicalIssueKey(
  item: Pick<SortableIssueIdentity, "provider" | "host" | "container" | "number">,
): string {
  return `${item.provider}|${item.host.toLowerCase()}|${item.container.toLowerCase()}|${item.number}`;
}

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Deterministic total ordering for issues so k-way merges across repositories,
 * hosts, and providers never reorder tied items across page boundaries.
 */
export function compareIssues(
  left: SortableIssueIdentity,
  right: SortableIssueIdentity,
  sort: IssueSort,
): number {
  const primary =
    sort === "oldest"
      ? parseIsoMs(left.createdAt) - parseIsoMs(right.createdAt)
      : sort === "created"
        ? parseIsoMs(right.createdAt) - parseIsoMs(left.createdAt)
        : parseIsoMs(right.updatedAt) - parseIsoMs(left.updatedAt);
  if (primary !== 0) {
    return primary;
  }
  const byUpdated = parseIsoMs(right.updatedAt) - parseIsoMs(left.updatedAt);
  if (byUpdated !== 0) {
    return byUpdated;
  }
  const byProvider = left.provider.localeCompare(right.provider);
  if (byProvider !== 0) {
    return byProvider;
  }
  const byHost = left.host.toLowerCase().localeCompare(right.host.toLowerCase());
  if (byHost !== 0) {
    return byHost;
  }
  const byContainer = left.container.toLowerCase().localeCompare(right.container.toLowerCase());
  if (byContainer !== 0) {
    return byContainer;
  }
  return right.number - left.number;
}

export interface MergeStreamSourceState<T extends SortableIssueIdentity> {
  readonly id: string;
  readonly cursor: string | null;
  readonly exhausted: boolean;
  readonly buffer: ReadonlyArray<T>;
}

export interface MergeStreamFetchResult<T extends SortableIssueIdentity> {
  readonly items: ReadonlyArray<T>;
  readonly nextCursor: string | null;
}

export interface MergeStreamStepResult<T extends SortableIssueIdentity, E> {
  readonly items: ReadonlyArray<T>;
  readonly sources: ReadonlyArray<MergeStreamSourceState<T>>;
  readonly seenKeys: ReadonlySet<string>;
  readonly hasMore: boolean;
  readonly errors: ReadonlyArray<{ readonly sourceId: string; readonly error: E }>;
}

/**
 * Lossless k-way merge step across N independently paginated sorted streams.
 *
 * Unemitted rows stay buffered inside their own stream state so advancing one
 * global page never discards unread rows from another repository or host.
 */
export function advanceMergedIssueStreams<T extends SortableIssueIdentity, E>(input: {
  readonly sources: ReadonlyArray<MergeStreamSourceState<T>>;
  readonly seenKeys: ReadonlySet<string>;
  readonly sort: IssueSort;
  readonly limit: number;
  readonly concurrency?: number;
  readonly fetchNext: (
    sourceId: string,
    cursor: string | null,
  ) => Effect.Effect<MergeStreamFetchResult<T>, E>;
}): Effect.Effect<MergeStreamStepResult<T, E>> {
  return Effect.gen(function* () {
    const concurrency = input.concurrency ?? 4;
    const states = input.sources.map((source) => ({
      id: source.id,
      cursor: source.cursor,
      exhausted: source.exhausted,
      buffer: [...source.buffer],
    }));
    const seen = new Set(input.seenKeys);
    const emitted: T[] = [];
    const errors: Array<{ readonly sourceId: string; readonly error: E }> = [];

    const refillEmpty = () => {
      const toFetch = states.filter((source) => !source.exhausted && source.buffer.length === 0);
      if (toFetch.length === 0) {
        return Effect.succeed(false);
      }
      return Effect.forEach(
        toFetch,
        (source) =>
          input.fetchNext(source.id, source.cursor).pipe(
            Effect.match({
              onSuccess: (page) => {
                const sorted = [...page.items].toSorted((left, right) =>
                  compareIssues(left, right, input.sort),
                );
                source.buffer = sorted;
                const previousCursor = source.cursor;
                source.cursor = page.nextCursor;
                if (
                  page.nextCursor === null ||
                  (page.items.length === 0 && page.nextCursor === previousCursor)
                ) {
                  source.exhausted = true;
                }
              },
              onFailure: (error) => {
                // Stop retrying this stream on this page, keep any error for the caller.
                source.exhausted = true;
                source.cursor = null;
                errors.push({ sourceId: source.id, error });
              },
            }),
          ),
        { concurrency, discard: true },
      ).pipe(Effect.as(true));
    };

    // Bounded safety iterations in case a stream yields only duplicates across pages.
    let refillRounds = 0;
    const maxRefillRounds = 8;

    while (emitted.length < input.limit) {
      while (
        refillRounds < maxRefillRounds &&
        states.some((source) => !source.exhausted && source.buffer.length === 0)
      ) {
        refillRounds += 1;
        yield* refillEmpty();
      }

      // Pick the globally best head across all non-empty buffers.
      let bestIndex = -1;
      for (let i = 0; i < states.length; i += 1) {
        const head = states[i]!.buffer[0];
        if (head === undefined) {
          continue;
        }
        if (bestIndex === -1) {
          bestIndex = i;
          continue;
        }
        const bestHead = states[bestIndex]!.buffer[0]!;
        if (compareIssues(head, bestHead, input.sort) < 0) {
          bestIndex = i;
        }
      }

      if (bestIndex === -1) {
        break;
      }

      const nextItem = states[bestIndex]!.buffer.shift()!;
      const key = canonicalIssueKey(nextItem);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      emitted.push(nextItem);
    }

    const hasMore = states.some((source) => source.buffer.length > 0 || !source.exhausted);

    return {
      items: emitted,
      sources: states.map((source) => ({
        id: source.id,
        cursor: source.cursor,
        exhausted: source.exhausted,
        buffer: source.buffer,
      })),
      seenKeys: seen,
      hasMore,
      errors,
    };
  });
}

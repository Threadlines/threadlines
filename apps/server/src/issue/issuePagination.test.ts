import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  advanceMergedIssueStreams,
  canonicalIssueKey,
  compareIssues,
  type MergeStreamSourceState,
  type SortableIssueIdentity,
} from "./issuePagination.ts";

interface TestItem extends SortableIssueIdentity {
  readonly id: string;
}

function makeItem(input: {
  readonly provider?: string;
  readonly host?: string;
  readonly container: string;
  readonly number: number;
  readonly updatedAt: string;
  readonly createdAt?: string;
}): TestItem {
  return {
    id: `${input.container}#${input.number}`,
    provider: input.provider ?? "github",
    host: input.host ?? "github.com",
    container: input.container,
    number: input.number,
    createdAt: input.createdAt ?? input.updatedAt,
    updatedAt: input.updatedAt,
  };
}

describe("issuePagination", () => {
  it("compares issues deterministically across updated, created, and oldest sorts", () => {
    const a = makeItem({
      container: "acme/a",
      number: 1,
      createdAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-05T10:00:00.000Z",
    });
    const b = makeItem({
      container: "acme/b",
      number: 2,
      createdAt: "2026-09-03T10:00:00.000Z",
      updatedAt: "2026-09-04T10:00:00.000Z",
    });

    expect(compareIssues(a, b, "updated")).toBeLessThan(0);
    expect(compareIssues(a, b, "created")).toBeGreaterThan(0);
    expect(compareIssues(a, b, "oldest")).toBeLessThan(0);
  });

  it.effect(
    "merges interleaved multi-repo streams across page boundaries without dropping items",
    () =>
      Effect.gen(function* () {
        const repoAPages: ReadonlyArray<ReadonlyArray<TestItem>> = [
          [
            makeItem({
              container: "acme/alpha",
              number: 10,
              updatedAt: "2026-09-10T10:00:00.000Z",
            }),
            makeItem({ container: "acme/alpha", number: 8, updatedAt: "2026-09-08T10:00:00.000Z" }),
            makeItem({ container: "acme/alpha", number: 4, updatedAt: "2026-09-04T10:00:00.000Z" }),
          ],
          [makeItem({ container: "acme/alpha", number: 1, updatedAt: "2026-09-01T10:00:00.000Z" })],
        ];
        const repoBPages: ReadonlyArray<ReadonlyArray<TestItem>> = [
          [
            makeItem({ container: "acme/beta", number: 9, updatedAt: "2026-09-09T10:00:00.000Z" }),
            makeItem({ container: "acme/beta", number: 7, updatedAt: "2026-09-07T10:00:00.000Z" }),
            makeItem({ container: "acme/beta", number: 5, updatedAt: "2026-09-05T10:00:00.000Z" }),
          ],
          [
            makeItem({ container: "acme/beta", number: 3, updatedAt: "2026-09-03T10:00:00.000Z" }),
            makeItem({ container: "acme/beta", number: 2, updatedAt: "2026-09-02T10:00:00.000Z" }),
          ],
        ];

        const fetchNext = (sourceId: string, cursor: string | null) => {
          const pageIndex = cursor ? Number(cursor) : 0;
          const pages = sourceId === "alpha" ? repoAPages : repoBPages;
          const items = pages[pageIndex] ?? [];
          const nextCursor = pageIndex + 1 < pages.length ? String(pageIndex + 1) : null;
          return Effect.succeed({ items, nextCursor });
        };

        let sources: ReadonlyArray<MergeStreamSourceState<TestItem>> = [
          { id: "alpha", cursor: null, exhausted: false, buffer: [] },
          { id: "beta", cursor: null, exhausted: false, buffer: [] },
        ];
        let seenKeys: ReadonlySet<string> = new Set();
        const collected: TestItem[] = [];

        // Walk 3 items at a time across the full merged stream.
        for (let page = 0; page < 4; page += 1) {
          const step = yield* advanceMergedIssueStreams({
            sources,
            seenKeys,
            sort: "updated",
            limit: 3,
            fetchNext,
          });
          collected.push(...step.items);
          sources = step.sources;
          seenKeys = step.seenKeys;
          if (!step.hasMore) break;
        }

        expect(collected.map((item) => item.id)).toEqual([
          "acme/alpha#10",
          "acme/beta#9",
          "acme/alpha#8",
          "acme/beta#7",
          "acme/beta#5",
          "acme/alpha#4",
          "acme/beta#3",
          "acme/beta#2",
          "acme/alpha#1",
        ]);
      }),
  );

  it.effect("deduplicates overlapping issues across streams and isolates failing streams", () =>
    Effect.gen(function* () {
      const shared = makeItem({
        container: "acme/shared",
        number: 42,
        updatedAt: "2026-09-10T10:00:00.000Z",
      });
      const unique = makeItem({
        container: "acme/other",
        number: 7,
        updatedAt: "2026-09-09T10:00:00.000Z",
      });

      const step = yield* advanceMergedIssueStreams<TestItem, string>({
        sources: [
          { id: "s1", cursor: null, exhausted: false, buffer: [] },
          { id: "s2", cursor: null, exhausted: false, buffer: [] },
          { id: "broken", cursor: null, exhausted: false, buffer: [] },
        ],
        seenKeys: new Set(),
        sort: "updated",
        limit: 10,
        fetchNext: (sourceId) => {
          if (sourceId === "broken") return Effect.fail("rate limited");
          if (sourceId === "s1") return Effect.succeed({ items: [shared], nextCursor: null });
          return Effect.succeed({ items: [shared, unique], nextCursor: null });
        },
      });

      expect(step.items.map((item) => canonicalIssueKey(item))).toEqual([
        canonicalIssueKey(shared),
        canonicalIssueKey(unique),
      ]);
      expect(step.errors).toEqual([{ sourceId: "broken", error: "rate limited" }]);
      expect(step.hasMore).toBe(false);
    }),
  );
});

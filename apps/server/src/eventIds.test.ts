import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { nextEventId, nextEventIdSync } from "./eventIds.ts";

describe("eventIds", () => {
  it("makes ids that are all different and each sort after the one before", () => {
    const ids = Array.from({ length: 1_000 }, (_, index) =>
      index % 2 === 0 ? nextEventIdSync() : Effect.runSync(nextEventId),
    );

    expect(ids).toEqual([...new Set(ids)].toSorted());
  });
});

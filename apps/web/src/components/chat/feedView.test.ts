import { describe, expect, it } from "vite-plus/test";

import { feedPartId, nextHeldFeed, NO_OPENED_FEEDS, withFeedOpen } from "./feedView";

describe("nextHeldFeed", () => {
  it("waits while the reader is away, and catches up with the step after they are back", () => {
    // Landed in the same millisecond: only their ids tell them apart.
    const [one, two, three] = ["1", "2", "3"].map((id) => ({ id, at: "now" }));
    const away = nextHeldFeed(null, { following: false, newest: one! });
    expect(away).toEqual({ at: "now", newestId: "1" });
    const missedOne = nextHeldFeed(away, { following: false, newest: two! });
    expect(missedOne).toEqual({ at: "now", newestId: "2" });
    // Coming back moves nothing.
    const back = nextHeldFeed(missedOne, { following: true, newest: two! });
    expect(back).toBe(missedOne);
    expect(nextHeldFeed(back, { following: true, newest: three! })).toBeNull();
  });
});

describe("withFeedOpen", () => {
  it("opens one part of a Feed at a time, and leaves the other Feeds alone", () => {
    const files = feedPartId("feed:1", "files");
    const failed = feedPartId("feed:1", "failed");
    const other = feedPartId("feed:12", "files");
    const both = withFeedOpen(withFeedOpen(NO_OPENED_FEEDS, files, true), other, true);
    expect([...withFeedOpen(both, failed, true)]).toEqual([other, failed]);
    expect(withFeedOpen(new Set([failed]), failed, false)).toBe(NO_OPENED_FEEDS);
  });
});

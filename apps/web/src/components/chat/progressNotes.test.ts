import { describe, expect, it } from "vite-plus/test";

import { nextHeldNotes } from "./progressNotes";

describe("nextHeldNotes", () => {
  it("waits while the reader is away, and catches up with the message after they are back", () => {
    // Written in the same millisecond: only their ids tell them apart.
    const [one, two, three] = ["1", "2", "3"].map((id) => ({ id, createdAt: "now" }));
    const away = nextHeldNotes(null, { following: false, newest: one! });
    expect(away).toEqual({ through: one, newestId: "1" });
    const missedOne = nextHeldNotes(away, { following: false, newest: two! });
    expect(missedOne).toEqual({ through: one, newestId: "2" });
    // Coming back moves nothing.
    const back = nextHeldNotes(missedOne, { following: true, newest: two! });
    expect(back).toBe(missedOne);
    expect(nextHeldNotes(back, { following: true, newest: three! })).toBeNull();
  });
});

import { describe, expect, it } from "vite-plus/test";

import { sortByName } from "./nameSort";

describe("sortByName", () => {
  it("sorts naturally case-insensitively with a deterministic tie-breaker", () => {
    const a = { name: "Studio 02", cwd: "/work/studio-02", key: "env-a:/work/studio-02" };
    const b = { name: "Studio 2", cwd: "/work/studio-2", key: "env-a:/work/studio-2" };
    const c = { name: "Studio 10", cwd: "/work/studio-10", key: "env-a:/work/studio-10" };
    const dupA = { name: "app", cwd: "/work/a/app", key: "env-a:/work/a/app" };
    const dupB = { name: "app", cwd: "/work/b/app", key: "env-a:/work/b/app" };

    const forward = sortByName([c, b, a, dupB, dupA]);
    const reversed = sortByName([dupA, dupB, a, b, c]);

    expect(forward.map((item) => item.key)).toEqual([dupA.key, dupB.key, a.key, b.key, c.key]);
    expect(reversed.map((item) => item.key)).toEqual(forward.map((item) => item.key));
  });
});

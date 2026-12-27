import { formatReleaseNotesBlock } from "@threadlines/shared/releaseNotes";
import { describe, expect, it } from "vite-plus/test";

import { describeWaitingNightly, selectNightlyBuilds } from "./whatsNew.logic";

it("leaves out of a nightly what the stable release you have already brought", () => {
  const release = (version: string, changes: ReadonlyArray<[title: string, pull: number]>) => ({
    version,
    body: formatReleaseNotesBlock({
      changes: changes.map(([title, pullRequest]) => ({ title, pullRequest })),
    }),
    url: "",
    publishedAt: null,
  });
  // The first nightly after 1.0.0 counts from the one before it, so it repeats #7.
  const releases = [
    release("1.0.1-nightly.20261226.12", [
      ["feat: new to everyone", 8],
      ["fix: in both", 7],
    ]),
    release("1.0.0", [["fix: in both", 7]]),
    release("1.0.0-nightly.20261225.11", [["feat: older", 6]]),
  ];
  const upTo = "1.0.1-nightly.20261226.12";
  const numbers = (after: string) =>
    selectNightlyBuilds(releases, { after, upTo }).builds.map(({ changes }) =>
      changes.map(({ pullRequest }) => pullRequest),
    );
  expect(numbers("1.0.0")).toEqual([[8]]);
  // From the nightly before it, both are new.
  expect(numbers("1.0.0-nightly.20261225.11")).toEqual([[8, 7]]);
});

describe("what the update card says about a waiting nightly", () => {
  const build = (
    number: number,
    changes: ReadonlyArray<[kind: "new" | "fixed", text: string]>,
  ) => ({
    version: `1.0.1-nightly.20261226.${number}`,
    build: number,
    publishedAt: null,
    url: "",
    changes: changes.map(([kind, text]) => ({ kind, text })),
  });

  it("counts the changes and names the first few, new ones first", () => {
    const builds = [
      build(12, [
        ["fixed", "Fix 1"],
        ["new", "New 1"],
      ]),
      build(11, [
        ["new", "New 2"],
        ["fixed", "Fix 2"],
      ]),
    ];
    const version = "1.0.1-nightly.20261226.12";
    expect(describeWaitingNightly({ version, builds, complete: true })).toEqual({
      line: "4 changes since yours",
      changes: ["New 1", "New 2", "Fix 1"],
      action: "See all 4",
    });
    // Nothing left to open when the card shows them all.
    expect(
      describeWaitingNightly({ version, builds: builds.slice(0, 1), complete: true })?.action,
    ).toBeNull();
    // GitHub's list stopped short of the running build, so 4 isn't the whole count.
    expect(describeWaitingNightly({ version, builds, complete: false })?.line).toBe(
      "4 changes in the newest builds",
    );
    // Or it doesn't have the newest build yet.
    const behind = { version: "1.0.1-nightly.20261226.13", builds, complete: true };
    expect(describeWaitingNightly(behind)?.line).toBe("4 changes in the newest builds");
    expect(describeWaitingNightly({ version, builds: [build(12, [])], complete: true })).toBeNull();
  });
});

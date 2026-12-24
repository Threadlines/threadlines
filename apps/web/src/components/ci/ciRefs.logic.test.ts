import { describe, expect, it } from "vite-plus/test";

import { ciRefChoices } from "./ciRefs.logic";

const LIST = { branches: ["feat/new", "main", "v2"], tags: ["v2.0.1", "v2"], hasMore: false };

describe("ciRefChoices", () => {
  it("leads with the default branch, also without a list", () => {
    const choices = { defaultBranch: "main", typed: "" };
    expect(ciRefChoices({ ...choices, list: undefined })).toEqual({ branches: ["main"], tags: [] });
    expect(ciRefChoices({ ...choices, list: LIST }).branches.slice(0, 2)).toEqual([
      "main",
      "feat/new",
    ]);
  });

  it("puts a name typed in full first, and says which one it is when a branch and a tag share it", () => {
    expect(ciRefChoices({ defaultBranch: "main", typed: "V2", list: LIST })).toEqual({
      branches: ["refs/heads/v2"],
      tags: ["refs/tags/v2", "v2.0.1"],
    });
  });
});

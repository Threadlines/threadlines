import { DEFAULT_CLIENT_SETTINGS } from "@threadlines/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  isGitHubStarProgressEligible,
  mergeClientSettingsPatch,
  mergeGitHubStarProgress,
  mergeGitHubStarPromptStatus,
} from "./githubStarState.ts";

describe("githubStarState", () => {
  it("merges prompt status monotonically so stale writes never downgrade it", () => {
    expect(mergeGitHubStarPromptStatus("pending", "shown")).toBe("shown");
    expect(mergeGitHubStarPromptStatus("shown", "pending")).toBe("shown");
    expect(mergeGitHubStarPromptStatus("dismissed", "shown")).toBe("dismissed");
    expect(mergeGitHubStarPromptStatus("starred", "dismissed")).toBe("starred");
    expect(mergeGitHubStarPromptStatus("dismissed", "starred")).toBe("starred");
  });

  it("unions progress across concurrent windows and deduplicates identical turn keys", () => {
    const base = { days: ["2026-12-07"], turnKeys: ["env:t1:turn1", "env:t1:turn2"] };
    const windowA = { days: ["2026-12-07"], turnKeys: ["env:t1:turn2", "env:t1:turn3"] };
    const windowB = { days: ["2026-12-08"], turnKeys: ["env:t2:turn4", "env:t2:turn5"] };

    const afterA = mergeGitHubStarProgress(base, windowA);
    expect(afterA.turnKeys).toEqual(["env:t1:turn1", "env:t1:turn2", "env:t1:turn3"]);
    expect(isGitHubStarProgressEligible(afterA)).toBe(false);

    const afterB = mergeGitHubStarProgress(afterA, windowB);
    expect(afterB.days).toEqual(["2026-12-07", "2026-12-08"]);
    expect(afterB.turnKeys).toEqual([
      "env:t1:turn1",
      "env:t1:turn2",
      "env:t1:turn3",
      "env:t2:turn4",
      "env:t2:turn5",
    ]);
    expect(isGitHubStarProgressEligible(afterB)).toBe(true);

    // Repeating the same turn from another window never double-counts it.
    const afterDuplicate = mergeGitHubStarProgress(afterA, windowA);
    expect(afterDuplicate.turnKeys).toEqual(["env:t1:turn1", "env:t1:turn2", "env:t1:turn3"]);
  });

  it("preserves monotonic star state when merging a full ClientSettingsPatch", () => {
    const current = {
      ...DEFAULT_CLIENT_SETTINGS,
      githubStarPromptStatus: "starred" as const,
      githubStarProgress: { days: ["2026-12-07"], turnKeys: ["env:t1:turn1"] },
    };
    const merged = mergeClientSettingsPatch(current, {
      githubStarPromptStatus: "shown",
      githubStarProgress: { days: ["2026-12-08"], turnKeys: ["env:t1:turn2"] },
    });
    expect(merged.githubStarPromptStatus).toBe("starred");
    expect(merged.githubStarProgress).toEqual({
      days: ["2026-12-07", "2026-12-08"],
      turnKeys: ["env:t1:turn1", "env:t1:turn2"],
    });
  });
});

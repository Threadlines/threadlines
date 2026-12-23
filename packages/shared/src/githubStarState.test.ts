import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@threadlines/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  canAskForGitHubStarOn,
  gitHubStarStatusAfterAsk,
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
    const base = { turnKeys: ["env:t1:turn1", "env:t1:turn2"] };
    const windowA = { turnKeys: ["env:t1:turn2", "env:t1:turn3"] };
    const windowB = { turnKeys: ["env:t2:turn4", "env:t2:turn5"] };

    const afterA = mergeGitHubStarProgress(base, windowA);
    expect(afterA.turnKeys).toEqual(["env:t1:turn1", "env:t1:turn2", "env:t1:turn3"]);
    expect(isGitHubStarProgressEligible(afterA)).toBe(false);

    const afterB = mergeGitHubStarProgress(afterA, windowB);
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

  it("asks again once on another day, unless it was dismissed or starred", () => {
    const today = "2026-12-23";
    const asked = (
      githubStarPromptStatus: "pending" | "shown" | "dismissed" | "starred",
      githubStarPromptLastDay: string | null,
    ) => ({ githubStarPromptStatus, githubStarPromptLastDay });

    expect(canAskForGitHubStarOn(asked("pending", null), today)).toBe(true);
    expect(canAskForGitHubStarOn(asked("shown", today), today)).toBe(false);
    expect(canAskForGitHubStarOn(asked("shown", "2026-12-22"), today)).toBe(true);
    expect(canAskForGitHubStarOn(asked("dismissed", "2026-12-22"), today)).toBe(false);
    expect(canAskForGitHubStarOn(asked("starred", "2026-12-22"), today)).toBe(false);

    // An older version keeps the status but drops the day. A client it leaves
    // after the first ask has one more; after the second it has none.
    const afterFirst = gitHubStarStatusAfterAsk("pending");
    const afterSecond = gitHubStarStatusAfterAsk(afterFirst);
    expect(canAskForGitHubStarOn(asked(afterFirst, null), today)).toBe(true);
    expect(canAskForGitHubStarOn(asked(afterSecond, null), today)).toBe(false);
  });

  it("preserves monotonic star state when merging a full ClientSettingsPatch", () => {
    const current = {
      ...DEFAULT_CLIENT_SETTINGS,
      githubStarPromptStatus: "starred" as const,
      githubStarPromptLastDay: "2026-12-08",
      githubStarProgress: { turnKeys: ["env:t1:turn1"] },
    };
    const merged = mergeClientSettingsPatch(current, {
      githubStarPromptStatus: "shown",
      githubStarPromptLastDay: "2026-12-07",
      githubStarProgress: { turnKeys: ["env:t1:turn2"] },
    });
    expect(merged.githubStarPromptStatus).toBe("starred");
    expect(merged.githubStarPromptLastDay).toBe("2026-12-08");
    expect(merged.githubStarProgress).toEqual({ turnKeys: ["env:t1:turn1", "env:t1:turn2"] });
  });

  it("keeps what another window closed or finished in a new install's first steps", () => {
    const started = {
      startedDay: "2026-12-08",
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("t1"),
      lastDay: "2026-12-09",
      done: ["answer"],
      closed: ["list"],
    };
    const merged = mergeClientSettingsPatch(
      { ...DEFAULT_CLIENT_SETTINGS, gettingStarted: started },
      {
        gettingStarted: {
          ...started,
          threadId: ThreadId.make("t2"),
          lastDay: "2026-12-08",
          done: ["second_agent"],
          closed: [],
        },
      },
    );
    expect(merged.gettingStarted).toEqual({ ...started, done: ["answer", "second_agent"] });
  });
});

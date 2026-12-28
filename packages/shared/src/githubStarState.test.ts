import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { canAskForGitHubStarOn } from "./githubStarState.ts";

describe("canAskForGitHubStarOn", () => {
  it("never asks on the day of the install's first message", () => {
    const state = {
      githubStarPromptStatus: "pending" as const,
      githubStarPromptLastDay: null,
      gettingStarted: {
        startedDay: "2026-12-26",
        lastDay: "2026-12-26",
        environmentId: EnvironmentId.make("environment-local"),
        threadId: ThreadId.make("thread-1"),
        done: [],
        closed: [],
      },
    };
    expect(canAskForGitHubStarOn(state, "2026-12-26")).toBe(false);
    expect(canAskForGitHubStarOn(state, "2026-12-27")).toBe(true);
  });
});

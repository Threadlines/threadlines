import { describe, expect, it } from "vite-plus/test";

import {
  effectiveCwdOf,
  resolveGeneralChatScratchCwd,
  resolveThreadWorkingCwd,
} from "./threadCwd.ts";

describe("resolveGeneralChatScratchCwd", () => {
  it("joins posix and windows roots with their native separator", () => {
    expect(resolveGeneralChatScratchCwd("/state/general-chats", "thread-1")).toBe(
      "/state/general-chats/threads/thread-1",
    );
    expect(resolveGeneralChatScratchCwd("/state/general-chats/", "thread-1")).toBe(
      "/state/general-chats/threads/thread-1",
    );
    expect(resolveGeneralChatScratchCwd("C:\\Users\\will\\general-chats\\", "thread-1")).toBe(
      "C:\\Users\\will\\general-chats\\threads\\thread-1",
    );
  });
});

describe("resolveThreadWorkingCwd", () => {
  it("always keeps general chats scoped to their per-thread scratch folder", () => {
    expect(
      resolveThreadWorkingCwd({
        projectCwd: "/state/general-chats",
        projectKind: "general-chat",
        threadId: "thread-1",
      }),
    ).toBe("/state/general-chats/threads/thread-1");
    expect(
      resolveThreadWorkingCwd({
        projectCwd: "/state/general-chats",
        projectKind: "general-chat",
        threadId: "thread-1",
        effectiveCwd: "/state/general-chats/threads/thread-other",
      }),
    ).toBe("/state/general-chats/threads/thread-1");
    expect(
      resolveThreadWorkingCwd({
        projectCwd: "/state/general-chats",
        projectKind: "general-chat",
        threadId: null,
      }),
    ).toBeNull();
    expect(
      resolveThreadWorkingCwd({
        projectCwd: "/repo/app",
        projectKind: "workspace",
        threadId: "thread-1",
        worktreePath: "/worktrees/a",
      }),
    ).toBe("/worktrees/a");
  });
});

describe("effectiveCwdOf", () => {
  it("replays an old subagent guess as no move, and keeps what the session reported", () => {
    // History recorded before Oct 2026 can still hold a checkout guessed from
    // an isolated subagent; it never moved the thread's own agent.
    expect(
      effectiveCwdOf({
        effectiveCwd: "/repo/.claude/worktrees/a",
        effectiveCwdSource: "subagent",
      }),
    ).toEqual({ effectiveCwd: null, effectiveCwdSource: null });
    expect(effectiveCwdOf({ effectiveCwd: "/repo/.claude/worktrees/a" })).toEqual({
      effectiveCwd: "/repo/.claude/worktrees/a",
      effectiveCwdSource: "session",
    });
    expect(effectiveCwdOf({ effectiveCwd: null, effectiveCwdSource: "selection" })).toEqual({
      effectiveCwd: null,
      effectiveCwdSource: "selection",
    });
  });
});

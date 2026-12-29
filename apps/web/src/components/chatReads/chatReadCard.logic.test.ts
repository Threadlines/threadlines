import {
  type ChatReadRequest,
  type ChatReadRequestChat,
  ChatReadRequestId,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatReadAnswers, groupByProject, isTicked, withTicks } from "./chatReadCard.logic";

const chat = (id: string, overrides: Partial<ChatReadRequestChat> = {}): ChatReadRequestChat => ({
  threadId: ThreadId.make(id),
  title: id,
  project: "app",
  lastActivityAt: "2026-12-29T10:00:00.000Z",
  suggested: true,
  ...overrides,
});

const request = (id: string): ChatReadRequest => ({
  requestId: ChatReadRequestId.make(id),
  from: null,
  askerThreadId: ThreadId.make("asking"),
  askerThreadTitle: "",
  agentName: "Codex",
  providerName: "OpenAI",
  purposes: [],
  chatCount: 1,
  createdAt: "2026-12-29T10:00:00.000Z",
  expiresAt: "2026-12-30T10:00:00.000Z",
});

describe("chat read card", () => {
  it("keeps the user's ticks when a chat joins, and leaves the new one unticked", () => {
    const before = [chat("one"), chat("two"), chat("three", { suggested: false })];
    const ticks = withTicks(undefined, before, [before[0]!], false);
    const after = [chat("joined"), ...before];
    expect(after.filter((item) => isTicked(ticks, item)).map((item) => item.threadId)).toEqual([
      "two",
    ]);
    // Untouched, the server's suggestion still stands for every chat.
    expect(after.filter((item) => isTicked(undefined, item))).toHaveLength(3);
  });

  it("answers each computer with every chat it listed and only its own ticked ones", () => {
    const mac = EnvironmentId.make("mac");
    const windows = EnvironmentId.make("windows");
    const onWindows = [chat("w1"), chat("w2")];
    const listed = [
      {
        environmentId: mac,
        request: request("on-mac"),
        chats: [chat("m1"), chat("m2", { suggested: false })],
        ticks: undefined,
      },
      {
        environmentId: windows,
        request: request("on-windows"),
        chats: onWindows,
        ticks: withTicks(undefined, onWindows, onWindows, false),
      },
    ];
    expect(chatReadAnswers(listed, true)).toEqual([
      {
        environmentId: mac,
        input: { requestId: "on-mac", seenIds: ["m1", "m2"], allowedIds: ["m1"] },
      },
      {
        environmentId: windows,
        input: { requestId: "on-windows", seenIds: ["w1", "w2"], allowedIds: [] },
      },
    ]);
    expect(chatReadAnswers(listed, false).flatMap(({ input }) => input.allowedIds)).toEqual([]);
  });

  it("groups by project, newest first, and filters on title and project", () => {
    const chats = [
      chat("old"),
      chat("new", { lastActivityAt: "2026-12-29T12:00:00.000Z" }),
      chat("talk", { project: null, lastActivityAt: "2026-12-29T11:00:00.000Z" }),
      chat("site", { project: "web", lastActivityAt: "2026-12-29T13:00:00.000Z" }),
    ];
    const shape = (filter: string) =>
      groupByProject(chats, filter).map(({ name, chats: members }) => [
        name,
        members.map((member) => member.title),
      ]);
    expect(shape("")).toEqual([
      ["web", ["site"]],
      ["app", ["new", "old"]],
      [null, ["talk"]],
    ]);
    expect(shape("APP ol")).toEqual([["app", ["old"]]]);
  });
});

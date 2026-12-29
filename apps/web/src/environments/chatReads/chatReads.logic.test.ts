import {
  type ChatReadRequest,
  ChatReadRequestId,
  type ChatReadsSnapshot,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ChatReadsByComputer,
  chatReadsAskedBy,
  chatReadsWaitingElsewhere,
  groupChatReadAsks,
  listOpenChatReads,
} from "./chatReads.logic";

const mac = EnvironmentId.make("mac");
const windows = EnvironmentId.make("windows");
const studio = EnvironmentId.make("studio");
const asking = ThreadId.make("asking");

function request(id: string, overrides: Partial<ChatReadRequest> = {}): ChatReadRequest {
  return {
    requestId: ChatReadRequestId.make(id),
    from: null,
    askerThreadId: asking,
    askerThreadTitle: "Release notes",
    agentName: "Codex",
    providerName: "OpenAI",
    purposes: [],
    chatCount: 1,
    createdAt: "2026-12-29T10:00:00.000Z",
    expiresAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

const snapshot = (parts: Partial<ChatReadsSnapshot>): ChatReadsSnapshot => ({
  requests: [],
  grants: [],
  waiting: [],
  ...parts,
});

const fromMac = { deviceId: "device-mac", environmentId: mac, label: "Mac" };

describe("chat read requests", () => {
  it("joins a chat's requests over every connected computer, one ask for each agent", () => {
    const byComputer: ChatReadsByComputer = {
      [mac]: {
        live: true,
        snapshot: snapshot({
          requests: [
            request("here"),
            request("other-agent", { agentName: "Claude", providerName: "Anthropic (Claude)" }),
            request("other-chat", { askerThreadId: ThreadId.make("another") }),
          ],
        }),
      },
      [windows]: {
        live: true,
        snapshot: snapshot({
          requests: [
            request("on-windows", { from: fromMac }),
            // A chat with the same id on Windows itself is another chat.
            request("windows-own"),
            request("answered", { from: fromMac }),
          ],
        }),
      },
      [studio]: {
        live: false,
        snapshot: snapshot({ requests: [request("offline", { from: fromMac })] }),
      },
    };
    const open = listOpenChatReads(byComputer, new Set(["windows:answered"]));
    const asks = groupChatReadAsks(
      chatReadsAskedBy(open, { environmentId: mac, threadId: asking }),
    );
    expect(
      asks.map((ask) => [ask.agentName, ask.requests.map((item) => item.request.requestId)]),
    ).toEqual([
      ["Codex", ["here", "on-windows"]],
      ["Claude", ["other-agent"]],
    ]);
  });

  it("names only the computers this app can't answer on", () => {
    const waiting = (environmentId: EnvironmentId, computer: string, threadId = asking) => ({
      threadId,
      requestId: ChatReadRequestId.make(computer),
      environmentId,
      computer,
    });
    const byComputer: ChatReadsByComputer = {
      [mac]: {
        live: true,
        snapshot: snapshot({
          waiting: [
            waiting(windows, "Windows PC"),
            waiting(studio, "Studio"),
            waiting(EnvironmentId.make("laptop"), "Laptop", ThreadId.make("another")),
          ],
        }),
      },
      [windows]: { live: true, snapshot: snapshot({}) },
    };
    expect(chatReadsWaitingElsewhere(byComputer, { environmentId: mac, threadId: asking })).toEqual(
      [{ environmentId: studio, computer: "Studio" }],
    );
  });
});

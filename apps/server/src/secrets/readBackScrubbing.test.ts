import { ProviderInstanceId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  scrubExternalThreadList,
  scrubSwarmSnapshot,
  scrubWorkflowRunFile,
} from "./readBackScrubbing.ts";
import { makeSecretScrubber } from "./SecretScrubber.ts";
import {
  swarmChannelOpaqueId,
  swarmMemberOpaqueId,
} from "../provider/antigravity/AntigravitySwarmBoard.ts";

describe("read-back scrubbing", () => {
  it("hides a key in what a person reads, never in ids or status words that equal it", () => {
    const scrubber = makeSecretScrubber();
    scrubber.watch("API_KEY", "not-ended");
    scrubber.watch("SESSION_KEY", "native-thread-7");

    expect(
      scrubWorkflowRunFile(scrubber, {
        text: "export KEY=not-ended",
        format: "text",
        truncated: false,
        unavailableReason: "not-ended",
        logs: ["using not-ended"],
      }),
    ).toEqual({
      text: "export KEY=[API_KEY hidden]",
      format: "text",
      truncated: false,
      unavailableReason: "not-ended",
      logs: ["using [API_KEY hidden]"],
    });

    const [candidate] = scrubExternalThreadList(scrubber, {
      data: [
        {
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: "native-thread-7",
          sessionId: "session-1",
          source: "cli",
          name: "Rotate native-thread-7",
          preview: "native-thread-7 leaked",
          cwd: "/workspace",
          cliVersion: "0.145.0",
          createdAt: "2026-07-19T10:00:00.000Z",
          updatedAt: "2026-07-19T10:05:00.000Z",
          status: "idle",
          canImport: true,
        },
      ],
    }).data;
    // The id goes back as it is: an import sends it back to find the session.
    expect(candidate?.providerThreadId).toBe("native-thread-7");
    expect(candidate?.name).toBe("Rotate [SESSION_KEY hidden]");
    expect(candidate?.preview).toBe("[SESSION_KEY hidden] leaked");
  });

  it("scrubs secrets in swarm handles, channels, metadata, and previews before clipping", () => {
    const scrubber = makeSecretScrubber();
    const channelSecret = "chan_secret_987654321";
    const handleSecret = "user_secret_123456789";
    const boundarySecret = "sk_live_boundary_secret_token_abcdef";
    scrubber.watch("CHAN_KEY", channelSecret);
    scrubber.watch("HANDLE_KEY", handleSecret);
    scrubber.watch("BOUNDARY_KEY", boundarySecret);

    const memberId = swarmMemberOpaqueId(handleSecret);
    const channelId = swarmChannelOpaqueId(channelSecret);
    const longActivity = `${"a".repeat(165)} ${boundarySecret} trailing words`;

    const scrubbed = scrubSwarmSnapshot(scrubber, {
      swarmId: "thread-1::coord-1",
      sessionLive: true,
      title: `Audit ${channelSecret}`,
      coordinatorId: memberId,
      coordinatorName: handleSecret,
      headSeq: 1,
      members: [
        {
          id: memberId,
          name: handleSecret,
          conversationId: "conv-1",
          role: `role-${handleSecret}`,
          isCoordinator: false,
          isRoleWorker: false,
          state: "working",
          model: `model-${handleSecret}`,
          workspace: `/tmp/${channelSecret}`,
          unreadCount: 0,
          postCount: 1,
          latestActivity: longActivity,
          lastError: `boom ${boundarySecret}`,
          canOpenTranscript: true,
        },
      ],
      membersTruncated: false,
      totalRosterEntries: 1,
      channels: [{ id: channelId, label: channelSecret }],
      posts: [
        {
          seq: 1,
          agentId: memberId,
          agent: handleSecret,
          channelId,
          channel: channelSecret,
          text: `Posted to #${channelSecret} by @${handleSecret}`,
          mentions: [{ id: memberId, label: handleSecret }],
          mentionsAll: false,
        },
      ],
      postsTruncated: false,
      overview: {
        headline: `Goal ${channelSecret}`,
        phase: { label: `Phase ${handleSecret}`, index: 1, total: 2 },
        attention: [
          {
            id: `att-${channelSecret}`,
            kind: "review",
            severity: "high",
            title: `Check ${handleSecret}`,
            why: `Because ${boundarySecret}`,
            refs: [{ kind: "member", memberId, memberLabel: handleSecret }],
          },
        ],
        workstreams: [
          {
            id: `ws-${handleSecret}`,
            title: `Work ${channelSecret}`,
            owners: [{ id: memberId, label: handleSecret }],
            state: "active",
            note: `Note ${boundarySecret}`,
            refs: [{ kind: "member", memberId, memberLabel: handleSecret }],
          },
        ],
        milestones: [],
        risks: [],
        stale: false,
      },
      activeWorkerCount: 1,
      totalWorkerCount: 1,
    });

    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain(channelSecret);
    expect(serialized).not.toContain(handleSecret);
    expect(serialized).not.toContain(boundarySecret);
    expect(serialized).not.toContain("sk_live_boundary");
    // Opaque lookup ids stay intact so filters and transcript drill-in keep working.
    expect(scrubbed.members[0]?.id).toBe(memberId);
    expect(scrubbed.posts[0]?.agentId).toBe(memberId);
    expect(scrubbed.posts[0]?.channelId).toBe(channelId);
    expect(scrubbed.channels[0]?.id).toBe(channelId);
    expect(scrubbed.members[0]?.latestActivity?.length).toBeLessThanOrEqual(180);
  });
});

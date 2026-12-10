import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ANTIGRAVITY_APP_DATA_DIR } from "./AntigravityRelease.ts";
import { canMakeSymlinks } from "../../testUtils/symlinks.ts";
import { scrubSwarmSnapshot } from "../../secrets/readBackScrubbing.ts";
import { makeSecretScrubber } from "../../secrets/SecretScrubber.ts";
import {
  readAntigravitySwarmMemberTranscript,
  readAntigravitySwarmState,
  swarmChannelOpaqueId,
  swarmMemberOpaqueId,
} from "./AntigravitySwarmBoard.ts";

async function writeJson(filePath: string, value: unknown) {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function writeLines(filePath: string, lines: ReadonlyArray<unknown>) {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const body = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  await NodeFSP.writeFile(filePath, `${body}\n`, "utf8");
}

function launchMessage(input: {
  readonly sender: string;
  readonly callId: string;
  readonly name: string;
  readonly brief: string;
  readonly toolName?: "swarm" | "invoke_subagent";
}) {
  const toolName = input.toolName ?? "swarm";
  return {
    sender: input.sender,
    content: input.brief,
    sourceMetadata: {
      tool: {
        conversationId: input.sender,
        toolCall: {
          id: input.callId,
          name: toolName,
          argumentsJson: JSON.stringify(
            toolName === "swarm"
              ? { action: "add", name: input.name, brief: input.brief }
              : { Role: input.name, Prompt: input.brief },
          ),
        },
      },
    },
  };
}

describe("AntigravitySwarmBoard", () => {
  const tempDirs: Array<string> = [];

  async function makeProfile() {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tl-swarm-board-"));
    tempDirs.push(dir);
    return {
      profileDir: dir,
      brain: (convId: string, ...rest: ReadonlyArray<string>) =>
        NodePath.join(dir, ANTIGRAVITY_APP_DATA_DIR, "brain", convId, ...rest),
    };
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads roster, board, narrator view.json, and verified member transcripts (including 2-hop helpers)", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const workerId = "worker-conv-1";
    const helperId = "helper-conv-2";
    const narratorId = "narrator-conv-1";

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Release audit",
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator", last_read_seq: 3 },
        auditor: {
          conversation_id: workerId,
          role: "worker",
          model: "gemini-4-neon",
          workspace: "worktree",
          wake_mode: "mentions",
          last_read_seq: 1,
        },
        helper: {
          conversation_id: helperId,
          role: "worker",
          model: "gemini-4-flash",
          desired_state: "WORKING",
          last_read_seq: 2,
        },
        narrator: {
          conversation_id: narratorId,
          role: "narrator",
          wake_mode: "anything",
          last_read_seq: 3,
        },
      },
    });

    await writeJson(
      brain(workerId, ".system_generated", "messages", "launch.json"),
      launchMessage({
        sender: parentId,
        callId: "call_add_auditor",
        name: "auditor",
        brief: "Audit auth checks",
      }),
    );
    await writeLines(brain(workerId, ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        content: "Checking auth middleware.",
        tool_calls: [],
      },
    ]);

    // Helper spawned by verified worker `auditor` (2-hop BFS ownership).
    await writeJson(
      brain(helperId, ".system_generated", "messages", "launch.json"),
      launchMessage({
        sender: workerId,
        callId: "call_add_helper",
        name: "helper",
        brief: "Check token parser",
      }),
    );
    // Transcript still ends on Round 1 reply, while members.json marks desired_state WORKING.
    await writeLines(brain(helperId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "PLANNER_RESPONSE", content: "Round 1 done.", tool_calls: [] },
    ]);

    await writeJson(
      brain(narratorId, ".system_generated", "messages", "launch.json"),
      launchMessage({
        sender: parentId,
        callId: "call_add_narrator",
        name: "narrator",
        brief: "Keep overview current",
      }),
    );
    // Narrator fallback view.json under narrator conversation.
    await writeJson(brain(narratorId, "swarm_view", "view.json"), {
      as_of_seq: 3,
      headline: "Auditing auth before release",
      phase: { label: "Verification", index: 2, total: 3 },
      attention: [
        {
          id: "att-1",
          kind: "fyi",
          severity: "low",
          title: "Low note",
          refs: [{ seq: 1 }],
        },
        {
          id: "att-2",
          kind: "decision",
          severity: "high",
          title: "Approve token rotation?",
          why: "Affects mobile clients",
          refs: [{ seq: 2 }, { member: "auditor" }, { seq: 999 }, { member: "ghost" }],
        },
      ],
      workstreams: [
        {
          id: "ws-1",
          title: "Auth middleware",
          owners: ["auditor", "ghost"],
          state: "active",
          note: "Reviewing sessions",
          refs: [{ seq: 2 }],
        },
      ],
      milestones: [{ id: "m-1", text: "Board initialized", refs: [{ seq: 1 }] }],
      risks: [{ id: "r-1", text: "Clock skew on refresh", refs: [{ member: "helper" }] }],
    });

    await writeLines(brain(parentId, ".system_generated", "swarm", "board.jsonl"), [
      {
        seq: 1,
        agent: "coordinator",
        text: "Briefing @auditor and @all on release audit.",
        time: "2026-11-29T10:00:00Z",
        kind: "brief",
      },
      {
        seq: 2,
        agent: "auditor",
        channel: "security",
        text: "@coordinator [done] Auth middleware verified.",
        time: "2026-11-29T10:05:00Z",
      },
      {
        seq: 3,
        agent: "helper",
        text: "Checking edge cases now.",
        time: "2026-11-29T10:06:00Z",
      },
    ]);

    const snapshot = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: true,
      }),
    );

    expect(snapshot).toBeDefined();
    expect(snapshot!.title).toBe("Release audit");
    expect(snapshot!.sessionLive).toBe(true);
    expect(snapshot!.headSeq).toBe(3);
    expect(snapshot!.totalWorkerCount).toBe(2);
    // Helper stays `working` despite Round 1 PLANNER_RESPONSE because desired_state is WORKING.
    expect(snapshot!.activeWorkerCount).toBe(1);
    expect(snapshot!.channels.map((c) => c.label)).toEqual(["main", "security"]);

    const auditor = snapshot!.members.find((m) => m.name === "auditor")!;
    expect(auditor).toMatchObject({
      id: swarmMemberOpaqueId("auditor"),
      state: "waiting",
      model: "gemini-4-neon",
      workspace: "worktree",
      unreadCount: 2,
      postCount: 1,
      canOpenTranscript: true,
      latestActivity: "Checking auth middleware.",
    });

    const helper = snapshot!.members.find((m) => m.name === "helper")!;
    expect(helper).toMatchObject({
      id: swarmMemberOpaqueId("helper"),
      state: "working",
      canOpenTranscript: true,
    });

    const coordinator = snapshot!.members.find((m) => m.isCoordinator)!;
    expect(coordinator.canOpenTranscript).toBe(false);

    // Overview ranks `decision` ahead of `fyi`, drops out-of-range seq 999 and unknown `ghost`.
    expect(snapshot!.overview?.headline).toBe("Auditing auth before release");
    expect(snapshot!.overview?.attention.map((a) => a.kind)).toEqual(["decision", "fyi"]);
    expect(snapshot!.overview?.attention[0]?.refs).toEqual([
      { kind: "seq", seq: 2 },
      { kind: "member", memberId: swarmMemberOpaqueId("auditor"), memberLabel: "auditor" },
    ]);
    expect(snapshot!.overview?.workstreams[0]?.owners).toEqual([
      { id: swarmMemberOpaqueId("auditor"), label: "auditor" },
    ]);

    // Posts use opaque channelId/agentId and extract mentions.
    expect(snapshot!.posts[0]?.mentionsAll).toBe(true);
    expect(snapshot!.posts[0]?.mentions).toEqual([
      { id: swarmMemberOpaqueId("auditor"), label: "auditor" },
    ]);
    expect(snapshot!.posts[1]?.channelId).toBe(swarmChannelOpaqueId("security"));

    // Verified 2-hop helper transcript opens cleanly by opaque memberId.
    const helperTranscript = await Effect.runPromise(
      readAntigravitySwarmMemberTranscript(profileDir, {
        sessionId: parentId,
        memberId: helper.id,
      }),
    );
    expect(helperTranscript?.childId).toBe(helperId);
    expect(helperTranscript?.entries.map((entry) => entry.text)).toContain("Round 1 done.");
  });

  it("refuses previews, narrator view.json, and transcripts for unverified unrelated conversations", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const unrelatedWorkerId = "unrelated-worker";
    const unrelatedNarratorId = "unrelated-narrator";

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Spoof test",
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator" },
        spoofed: { conversation_id: unrelatedWorkerId, role: "worker" },
        narrator: { conversation_id: unrelatedNarratorId, role: "narrator" },
      },
    });
    // Unrelated worker belongs to a DIFFERENT parent and holds private transcript text.
    await writeJson(
      brain(unrelatedWorkerId, ".system_generated", "messages", "launch.json"),
      launchMessage({
        sender: "other-parent",
        callId: "call_other",
        name: "spoofed",
        brief: "PRIVATE_WORKER_SECRET",
      }),
    );
    await writeLines(brain(unrelatedWorkerId, ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 0,
        type: "ERROR_MESSAGE",
        error: "PRIVATE_ERROR_LEAK",
        tool_calls: [],
      },
    ]);
    // Unrelated narrator has no launch from parentId and holds private overview text.
    await writeJson(brain(unrelatedNarratorId, "swarm_view", "view.json"), {
      headline: "PRIVATE_NARRATOR_LEAK",
    });

    const snapshot = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: true,
      }),
    );

    expect(snapshot).toBeDefined();
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("PRIVATE_WORKER_SECRET");
    expect(serialized).not.toContain("PRIVATE_ERROR_LEAK");
    expect(serialized).not.toContain("PRIVATE_NARRATOR_LEAK");
    const spoofed = snapshot!.members.find((m) => m.name === "spoofed")!;
    expect(spoofed.canOpenTranscript).toBe(false);
    expect(spoofed.lastError).toBeUndefined();
    expect(snapshot!.overview).toBeUndefined();

    const transcript = await Effect.runPromise(
      readAntigravitySwarmMemberTranscript(profileDir, {
        sessionId: parentId,
        memberId: spoofed.id,
      }),
    );
    expect(transcript).toBeUndefined();
  });

  it("rejects incomplete swarm inbox records without affirmative action:add evidence", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const incompleteWorkerId = "incomplete-worker";
    const incompleteNarratorId = "incomplete-narrator";

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Incomplete launch test",
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator" },
        shady: { conversation_id: incompleteWorkerId, role: "worker" },
        narrator: { conversation_id: incompleteNarratorId, role: "narrator" },
      },
    });
    // Coordinator inbox record with `swarm` tool call but missing `argumentsJson`.
    const incompleteMsg = {
      sender: parentId,
      content: "Not a launch",
      sourceMetadata: {
        tool: {
          conversationId: parentId,
          toolCall: { id: "call_incomplete", name: "swarm" },
        },
      },
    };
    await writeJson(
      brain(incompleteWorkerId, ".system_generated", "messages", "m1.json"),
      incompleteMsg,
    );
    await writeLines(brain(incompleteWorkerId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 0, type: "ERROR_MESSAGE", error: "PRIVATE_INCOMPLETE_ERR", tool_calls: [] },
    ]);
    await writeJson(
      brain(incompleteNarratorId, ".system_generated", "messages", "m1.json"),
      incompleteMsg,
    );
    await writeJson(brain(incompleteNarratorId, "swarm_view", "view.json"), {
      headline: "PRIVATE_INCOMPLETE_OVERVIEW",
    });

    const snapshot = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: true,
      }),
    );
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("PRIVATE_INCOMPLETE_ERR");
    expect(serialized).not.toContain("PRIVATE_INCOMPLETE_OVERVIEW");
    const shady = snapshot!.members.find((m) => m.name === "shady")!;
    expect(shady.canOpenTranscript).toBe(false);
    expect(snapshot!.overview).toBeUndefined();

    const transcript = await Effect.runPromise(
      readAntigravitySwarmMemberTranscript(profileDir, {
        sessionId: parentId,
        memberId: shady.id,
      }),
    );
    expect(transcript).toBeUndefined();
  });

  it("scrubs secrets crossing the 200-char title clip boundary and in free-form disk fields", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const scrubber = makeSecretScrubber();
    const boundarySecret = "sk_live_boundary_crossing_secret_999888777";
    const kindSecret = "kind_secret_444555666";
    const wakeSecret = "wake_secret_111222333";
    const timeSecret = "time_secret_777888999";
    scrubber.watch("BOUNDARY", boundarySecret);
    scrubber.watch("KIND", kindSecret);
    scrubber.watch("WAKE", wakeSecret);
    scrubber.watch("TIME", timeSecret);

    // Put `boundarySecret` right across the start of the 200-char retained tail.
    const longTitle = `${"x".repeat(80)}${boundarySecret}${"y".repeat(185)}`;

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: longTitle,
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator" },
        worker: { conversation_id: "worker-conv", role: "worker", wake_mode: wakeSecret },
      },
    });
    await writeLines(brain(parentId, ".system_generated", "swarm", "board.jsonl"), [
      {
        seq: 1,
        agent: "coordinator",
        text: "Hello board",
        kind: kindSecret,
        time: timeSecret,
      },
    ]);
    await writeJson(brain(parentId, ".system_generated", "swarm", "view.json"), {
      headline: "Summary",
      updated_at: timeSecret,
    });

    const rawSnapshot = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: true,
        scrubText: (value) => scrubber.scrubText(value).text,
      }),
    );
    const scrubbed = scrubSwarmSnapshot(scrubber, rawSnapshot!);
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain(boundarySecret);
    expect(serialized).not.toContain("999888777");
    expect(serialized).not.toContain(kindSecret);
    expect(serialized).not.toContain(wakeSecret);
    expect(serialized).not.toContain(timeSecret);
  });

  it("matches only opaque member ids so an earlier handle cannot shadow another member", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const targetOpaqueId = swarmMemberOpaqueId("member-2");

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Collision test",
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator" },
        // Earlier member whose raw handle literally equals member-2's opaque id.
        [targetOpaqueId]: { conversation_id: "conv-shadow", role: "worker" },
        "member-2": { conversation_id: "conv-real-2", role: "worker" },
      },
    });
    for (const [convId, name, text] of [
      ["conv-shadow", targetOpaqueId, "Wrong shadow transcript"],
      ["conv-real-2", "member-2", "Real member-2 transcript"],
    ] as const) {
      await writeJson(
        brain(convId, ".system_generated", "messages", "launch.json"),
        launchMessage({ sender: parentId, callId: `call_${convId}`, name, brief: `Run ${name}` }),
      );
      await writeLines(brain(convId, ".system_generated", "logs", "transcript.jsonl"), [
        { step_index: 0, type: "PLANNER_RESPONSE", content: text, tool_calls: [] },
      ]);
    }

    const transcript = await Effect.runPromise(
      readAntigravitySwarmMemberTranscript(profileDir, {
        sessionId: parentId,
        memberId: targetOpaqueId,
      }),
    );
    expect(transcript?.childId).toBe("conv-real-2");
    expect(transcript?.entries.map((e) => e.text)).toContain("Real member-2 transcript");
  });

  it("rejects path traversal ids and symlinked swarm files", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const outsideDir = NodePath.join(profileDir, "outside-swarm");
    const outsideFile = NodePath.join(outsideDir, "members.json");
    await NodeFSP.mkdir(outsideDir, { recursive: true });
    await NodeFSP.writeFile(outsideFile, JSON.stringify({ title: "Outside", members: {} }), "utf8");

    // Directory link/junction escaping the profile must be refused on every OS.
    const linkedParentId = "coord-linked-dir";
    await NodeFSP.mkdir(brain(linkedParentId, ".system_generated"), { recursive: true });
    await NodeFSP.symlink(
      outsideDir,
      brain(linkedParentId, ".system_generated", "swarm"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const linkedDirResult = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: linkedParentId,
        swarmId: `thread-1::${linkedParentId}`,
        sessionLive: true,
      }),
    );
    expect(linkedDirResult).toBeUndefined();

    if (canMakeSymlinks) {
      await NodeFSP.mkdir(brain(parentId, ".system_generated", "swarm"), { recursive: true });
      await NodeFSP.symlink(
        outsideFile,
        brain(parentId, ".system_generated", "swarm", "members.json"),
      );

      const symlinkResult = await Effect.runPromise(
        readAntigravitySwarmState(profileDir, {
          sessionId: parentId,
          swarmId: "thread-1::coord-1",
          sessionLive: true,
        }),
      );
      expect(symlinkResult).toBeUndefined();
    }

    const traversalResult = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: "../escape",
        swarmId: "thread-1::../escape",
        sessionLive: true,
      }),
    );
    expect(traversalResult).toBeUndefined();
  });

  it("locates an earlier post via aroundSeq outside the recent postLimit and marks missing seqs", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Long board",
      members: {
        coordinator: { conversation_id: parentId, role: "coordinator" },
      },
    });
    const posts = Array.from({ length: 12 }, (_, idx) => ({
      seq: idx + 1,
      agent: "coordinator",
      text: `Message number ${idx + 1}`,
    }));
    await writeLines(brain(parentId, ".system_generated", "swarm", "board.jsonl"), posts);

    const found = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: false,
        postLimit: 3,
        aroundSeq: 2,
      }),
    );
    expect(found?.postsTruncated).toBe(true);
    expect(found?.posts.map((p) => p.seq)).toEqual([10, 11, 12]);
    expect(found?.targetPost?.seq).toBe(2);
    expect(found?.targetPost?.text).toBe("Message number 2");
    expect(found?.targetSeqMissing).toBeUndefined();

    const missing = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: false,
        postLimit: 3,
        aroundSeq: 99,
      }),
    );
    expect(missing?.targetPost).toBeUndefined();
    expect(missing?.targetSeqMissing).toBe(true);
  });

  it("flags membersTruncated when members.json exceeds the 64-member cap", async () => {
    const { profileDir, brain } = await makeProfile();
    const parentId = "coord-1";
    const members: Record<string, unknown> = {};
    for (let i = 1; i <= 70; i++) {
      members[`worker-${i}`] = { conversation_id: `worker-conv-${i}`, role: "worker" };
    }
    members.coordinator = { conversation_id: parentId, role: "coordinator" };

    await writeJson(brain(parentId, ".system_generated", "swarm", "members.json"), {
      title: "Huge swarm",
      members,
    });

    const snapshot = await Effect.runPromise(
      readAntigravitySwarmState(profileDir, {
        sessionId: parentId,
        swarmId: "thread-1::coord-1",
        sessionLive: true,
      }),
    );
    expect(snapshot?.membersTruncated).toBe(true);
    expect(snapshot?.totalRosterEntries).toBe(71);
    expect(snapshot?.members.length).toBe(64);
    expect(snapshot?.members.some((m) => m.isCoordinator)).toBe(true);
  });
});

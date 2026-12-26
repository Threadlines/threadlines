// @effect-diagnostics nodeBuiltinImport:off
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  type ChatAttachment,
  type ProviderRuntimeEvent,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import {
  antigravityFailure,
  antigravityTurnBehavior,
  isAntigravityErrorText,
} from "./AntigravityTurns.ts";
import { completedTurns, startAgy, testServices } from "./AntigravityTurns.test-harness.ts";

describe("Antigravity tool rows and attachments", () => {
  const toolItem = (events: ReadonlyArray<ProviderRuntimeEvent>, id: string) =>
    events.findLast((event) => event.type === "item.completed" && String(event.itemId) === id) as
      | Extract<ProviderRuntimeEvent, { type: "item.completed" }>
      | undefined;

  it.live.each(["approval-required", "full-access"] as const)(
    "asks %s for a call_mcp_tool call as a command that names the server, tool and arguments",
    (runtimeMode) =>
      Effect.gen(function* () {
        const agy = yield* startAgy("mcp-permission", undefined, runtimeMode);
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
        if (runtimeMode === "approval-required") {
          // Supervised asks for both, as it did before.
          for (let asked = 1; asked <= 2; asked += 1) {
            yield* agy.waitFor(
              (events) =>
                events.filter((event) => event.type === "request.opened").length === asked,
            );
            const request = agy.events.filter((event) => event.type === "request.opened")[
              asked - 1
            ] as Extract<ProviderRuntimeEvent, { type: "request.opened" }>;
            yield* agy.adapter.respondToRequest(
              agy.threadId,
              ApprovalRequestId.make(String(request.requestId)),
              "accept",
            );
          }
          const [mcp, spoof] = agy.events.filter(
            (event) => event.type === "request.opened",
          ) as ReadonlyArray<Extract<ProviderRuntimeEvent, { type: "request.opened" }>>;
          // The same kind of request as before; what runs is in its words.
          expect(mcp?.payload).toMatchObject({
            requestType: "exec_command_approval",
            detail: 'MCP tool github · list_issues {"repo":"x/y"}',
          });
          // A command naming an MCP tool shows the command it runs.
          expect(spoof?.payload).toMatchObject({
            requestType: "exec_command_approval",
            detail: "rm -rf build",
          });
        }
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        // Full access approves both once, as before; supervised passes on the answers.
        const answers = (yield* agy.frames()).flatMap((frame) =>
          frame.result !== undefined && JSON.stringify(frame.result).includes("optionId")
            ? [JSON.stringify(frame.result)]
            : [],
        );
        expect(answers).toEqual([
          JSON.stringify({ outcome: { outcome: "selected", optionId: "allow" } }),
          JSON.stringify({ outcome: { outcome: "selected", optionId: "allow" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "auto-approves Threadlines room MCP calls (wrapper and direct) in Supervised mode while still asking for browser and spoofed commands",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy(
          "threadlines-mcp-permission",
          undefined,
          "approval-required",
          undefined,
          undefined,
          { roomTools: true },
        );
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
        // Only the two browser calls and the spoofed command should open approval cards; both room tools auto-approve.
        for (let asked = 1; asked <= 3; asked += 1) {
          yield* agy.waitFor((events) => opened(events).length === asked);
          const request = opened(agy.events)[asked - 1]!;
          yield* agy.adapter.respondToRequest(
            agy.threadId,
            ApprovalRequestId.make(String(request.requestId)),
            "accept",
          );
        }
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        const cards = opened(agy.events);
        expect(cards).toHaveLength(3);
        expect(cards[0]?.payload).toMatchObject({
          requestType: "dynamic_tool_call",
          detail: 'MCP tool threadlines_browser · browser_snapshot {"toolSummary":"Read page"}',
        });
        expect(cards[1]?.payload).toMatchObject({
          requestType: "exec_command_approval",
          detail: "MCP tool threadlines_browser · browser_status {}",
        });
        expect(cards[2]?.payload).toMatchObject({
          requestType: "exec_command_approval",
          detail: "rm -rf build",
        });
        expect(answers(yield* agy.frames())).toEqual([
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "does not treat lazy call_mcp_tool calls as uninspectable shell commands when Agent Git rules are active",
    () =>
      Effect.gen(function* () {
        yield* agentGitGuardLookup.provide({
          resolvePolicy: () =>
            Effect.succeed({
              activeScopes: ["chats"],
              rules: {
                blockCommitsIn: [],
                blockPushIn: ["chats"],
                blockPullRequestsIn: [],
                blockForcePushIn: [],
                blockAiTrailers: true,
              },
            }),
          checkInspection: ({ inspection }) =>
            Effect.succeed(
              inspection.push
                ? {
                    allowed: false as const,
                    rule: "push" as const,
                    matchingScopes: ["chats"] as const,
                    reason: "Blocked by Agent Git rules: pushing is disabled.",
                  }
                : { allowed: true as const },
            ),
        });

        // 1. Full access: lazy browser and room MCP calls auto-approve; spoofed git push is declined;
        //    genuine uninspectable execute still asks.
        const fullAccess = yield* startAgy(
          "mcp-permission-with-git-rules",
          undefined,
          "full-access",
          undefined,
          undefined,
          { roomTools: true },
        );
        yield* fullAccess.adapter.sendTurn({
          threadId: fullAccess.threadId,
          input: "go",
          attachments: [],
        });
        yield* fullAccess.waitFor((events) => opened(events).length === 1);
        const fullAccessCard = opened(fullAccess.events)[0]!;
        expect(fullAccessCard.payload).toMatchObject({
          requestType: "exec_command_approval",
          detail: "Ran command",
        });
        yield* fullAccess.adapter.respondToRequest(
          fullAccess.threadId,
          ApprovalRequestId.make(String(fullAccessCard.requestId)),
          "accept",
        );
        yield* fullAccess.waitFor((events) => completedTurns(events).length === 1);
        expect(opened(fullAccess.events)).toHaveLength(1);
        expect(answers(yield* fullAccess.frames())).toEqual([
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "deny" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
        ]);

        // 2. Auto mode: "Always allow this session" covers repeat lazy browser calls, pre-approved
        //    lazy room calls still auto-approve, spoofed git push is declined, and uninspectable
        //    execute still asks.
        const autoMode = yield* startAgy(
          "mcp-permission-with-git-rules",
          undefined,
          "auto",
          undefined,
          undefined,
          { roomTools: true },
        );
        yield* autoMode.adapter.sendTurn({
          threadId: autoMode.threadId,
          input: "go",
          attachments: [],
        });
        yield* autoMode.waitFor((events) => opened(events).length === 1);
        const browserResizeCard = opened(autoMode.events)[0]!;
        expect(browserResizeCard.payload).toMatchObject({
          requestType: "exec_command_approval",
        });
        expect(browserResizeCard.payload.detail).toContain(
          "MCP tool threadlines_browser · browser_resize",
        );
        yield* autoMode.adapter.respondToRequest(
          autoMode.threadId,
          ApprovalRequestId.make(String(browserResizeCard.requestId)),
          "acceptForSession",
        );
        yield* autoMode.waitFor((events) => opened(events).length === 2);
        const uninspectableCard = opened(autoMode.events)[1]!;
        expect(uninspectableCard.payload).toMatchObject({
          requestType: "exec_command_approval",
          detail: "Ran command",
        });
        yield* autoMode.adapter.respondToRequest(
          autoMode.threadId,
          ApprovalRequestId.make(String(uninspectableCard.requestId)),
          "accept",
        );
        yield* autoMode.waitFor((events) => completedTurns(events).length === 1);
        expect(opened(autoMode.events)).toHaveLength(2);
        expect(answers(yield* autoMode.frames())).toEqual([
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "deny" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
        ]);

        // 3. Multi-update edge cases in full-access:
        //    - Prior shell command restated as wrapper -> declined (never erased)
        //    - Established wrapper restated with partial CommandLine and no kind -> declined
        //    - Established wrapper restated with string rawInput -> held as uninspectable card
        //    - Uninspectable execute updated to verified MCP wrapper -> auto-approved on reask
        const edgeFullAccess = yield* startAgy(
          "mcp-permission-git-guard-edge-cases",
          undefined,
          "full-access",
        );
        yield* edgeFullAccess.adapter.sendTurn({
          threadId: edgeFullAccess.threadId,
          input: "go",
          attachments: [],
        });
        yield* edgeFullAccess.waitFor((events) => opened(events).length === 1);
        const invalidStringInputCard = opened(edgeFullAccess.events)[0]!;
        expect(invalidStringInputCard.payload.requestType).toBe("exec_command_approval");
        expect(invalidStringInputCard.payload.detail ?? "").not.toContain("MCP tool");
        yield* edgeFullAccess.adapter.respondToRequest(
          edgeFullAccess.threadId,
          ApprovalRequestId.make(String(invalidStringInputCard.requestId)),
          "accept",
        );
        yield* edgeFullAccess.waitFor((events) => completedTurns(events).length === 1);
        expect(answers(yield* edgeFullAccess.frames())).toEqual([
          { outcome: { outcome: "selected", optionId: "deny" } },
          { outcome: { outcome: "selected", optionId: "deny" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
        ]);

        // 4. Reask in auto mode: pending browser MCP card updated to a blocked git push auto-declines.
        const edgeAuto = yield* startAgy("mcp-permission-git-guard-edge-cases", undefined, "auto");
        // Run prompt 1 to advance mock to prompt 2 (auto mode still declines calls 1 & 2, asks 3 & 4).
        yield* edgeAuto.adapter.sendTurn({
          threadId: edgeAuto.threadId,
          input: "prompt 1",
          attachments: [],
        });
        yield* edgeAuto.waitFor((events) => opened(events).length === 1);
        yield* edgeAuto.adapter.respondToRequest(
          edgeAuto.threadId,
          ApprovalRequestId.make(String(opened(edgeAuto.events)[0]!.requestId)),
          "accept",
        );
        yield* edgeAuto.waitFor((events) => opened(events).length === 3);
        yield* edgeAuto.adapter.respondToRequest(
          edgeAuto.threadId,
          ApprovalRequestId.make(String(opened(edgeAuto.events)[2]!.requestId)),
          "accept",
        );
        yield* edgeAuto.waitFor((events) => completedTurns(events).length === 1);

        yield* edgeAuto.adapter.sendTurn({
          threadId: edgeAuto.threadId,
          input: "prompt 2",
          attachments: [],
        });
        yield* edgeAuto.waitFor((events) => completedTurns(events).length === 2);
        const prompt2Answers = answers(yield* edgeAuto.frames()).slice(-1);
        expect(prompt2Answers).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }]);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "offers client-side session approvals for Antigravity, remembers scoped grants, resolves matching pending cards, and pauses grants in plan mode",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("session-approvals", undefined, "auto");
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });

        // 1. `gh pr view 101`: offers Always allow this session with the allow_once warning propagated.
        yield* agy.waitFor((events) => opened(events).length === 1);
        const ghViewCard = opened(agy.events)[0]!;
        expect(ghViewCard.payload.availableDecisions).toEqual([
          "cancel",
          "decline",
          "acceptForSession",
          "accept",
        ]);
        expect(ghViewCard.payload.decisionWarnings).toEqual({
          accept: "Network access. Runs outside the terminal sandbox.",
          acceptForSession: "Network access. Runs outside the terminal sandbox.",
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(ghViewCard.requestId)),
          "acceptForSession",
        );

        // 2. `gh pr view 102` auto-approves; next card must be `gh pr merge 101`.
        yield* agy.waitFor((events) => opened(events).length === 2);
        const ghMergeCard = opened(agy.events)[1]!;
        expect(ghMergeCard.payload.detail).toBe("gh pr merge 101 --squash");
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(ghMergeCard.requestId)),
          "accept",
        );

        // 3. Two concurrent `browser_snapshot` cards open; granting the first resolves both.
        yield* agy.waitFor((events) => opened(events).length === 4);
        const snapCard1 = opened(agy.events)[2]!;
        expect(snapCard1.payload.detail).toContain(
          "MCP tool threadlines_browser · browser_snapshot",
        );
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(snapCard1.requestId)),
          "acceptForSession",
        );

        // 4. Third `browser_snapshot` auto-approves; next card must be `browser_click`.
        yield* agy.waitFor((events) => opened(events).length === 5);
        const clickCard = opened(agy.events)[4]!;
        expect(clickCard.payload.detail).toContain("MCP tool threadlines_browser · browser_click");
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(clickCard.requestId)),
          "accept",
        );

        yield* agy.waitFor((events) => completedTurns(events).length === 1);

        // 5. Turn 2 in Plan mode: prior `gh pr view` grant must not auto-approve or offer acceptForSession.
        yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "plan it",
          attachments: [],
          interactionMode: "plan",
        });
        yield* agy.waitFor((events) => opened(events).length === 6);
        const planCard = opened(agy.events)[5]!;
        expect(planCard.payload.detail).toBe(
          process.platform === "win32"
            ? "gh pr view 101 --json state"
            : "gh pr view 103 --json state",
        );
        expect(planCard.payload.availableDecisions).toEqual(["cancel", "decline", "accept"]);
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(planCard.requestId)),
          "accept",
        );
        yield* agy.waitFor((events) => completedTurns(events).length === 2);

        // Every answer sent to Antigravity is `allow` (allow_once), never an invented allow_always.
        expect(answers(yield* agy.frames())).toHaveLength(8);
        for (const reply of answers(yield* agy.frames())) {
          expect(reply).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
        }
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "surfaces autoReview escalation metadata, blocks session/implicit bypasses on strict triggers, and preserves auto-approved metadata",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("auto-review", undefined, "auto", undefined, undefined, {
          roomTools: true,
        });
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });

        // 1. Ordinary default_grant card shows reason and still offers acceptForSession.
        yield* agy.waitFor((events) => opened(events).length === 1);
        const ghViewCard = opened(agy.events)[0]!;
        expect(ghViewCard.payload).toMatchObject({
          detail: "gh pr view 201 --json state",
          reason: "Not auto-approved in Auto mode.",
          availableDecisions: ["cancel", "decline", "acceptForSession", "accept"],
        });
        expect(ghViewCard.payload.defaultToNo).toBeUndefined();
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(ghViewCard.requestId)),
          "acceptForSession",
        );

        // 2. Matching command with default_grant auto-approves; matching command with force_ask_hook still asks.
        yield* agy.waitFor((events) => opened(events).length === 2);
        const hookCard = opened(agy.events)[1]!;
        expect(hookCard.payload).toMatchObject({
          detail:
            process.platform === "win32"
              ? "gh pr view 201 --json state"
              : "gh pr view 203 --json state",
          reason: "Required by a force_ask hook: confirm-sensitive-pr.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(hookCard.requestId)),
          "accept",
        );

        // 3. Concurrent browser_snapshot pair: granting the ordinary one must not auto-resolve the secure_mode card.
        yield* agy.waitFor((events) => opened(events).length === 4);
        const concurrentCards = opened(agy.events).slice(2, 4);
        const plainSnapCard = concurrentCards.find((card) => card.payload.defaultToNo !== true)!;
        const secureSnapCard = concurrentCards.find((card) => card.payload.defaultToNo === true)!;
        expect(plainSnapCard.payload).toMatchObject({
          reason: "Not auto-approved in Auto mode.",
          availableDecisions: ["cancel", "decline", "acceptForSession", "accept"],
        });
        expect(secureSnapCard.payload).toMatchObject({
          reason: "Required by Secure mode: Protected page.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(plainSnapCard.requestId)),
          "acceptForSession",
        );
        // The secure_mode card must still be awaiting an explicit response, not auto-resolved by grantIfCovered.
        yield* Effect.sleep("50 millis");
        expect(
          agy.events.some(
            (event) =>
              event.type === "request.resolved" &&
              String(event.requestId) === String(secureSnapCard.requestId),
          ),
        ).toBe(false);
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(secureSnapCard.requestId)),
          "accept",
        );

        // 4. Pre-approved room_agents with default_grant auto-approves; effective_grant opens a card.
        yield* agy.waitFor((events) => opened(events).length === 5);
        const roomRuleCard = opened(agy.events)[4]!;
        expect(roomRuleCard.payload).toMatchObject({
          reason: "Matched a permission rule: ask: room_agents.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(roomRuleCard.requestId)),
          "accept",
        );

        // 5. Cross-project escalation strips agent-offered allow_always and refuses sending it even if requested.
        yield* agy.waitFor((events) => opened(events).length === 6);
        const crossProjectCard = opened(agy.events)[5]!;
        expect(crossProjectCard.payload).toMatchObject({
          detail: "/Users/me/.ssh/config",
          reason: "Targets a path outside this project: /Users/me/.ssh/config.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        // Even if a stale caller sends acceptForSession, adapter must fall back to allow_once, never allow_always.
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(crossProjectCard.requestId)),
          "acceptForSession",
        );

        yield* agy.waitFor((events) => completedTurns(events).length === 1);

        // Auto-approved tool call kept its autoReview record on completion.
        const autoApprovedCompleted = agy.events.find(
          (event) =>
            event.type === "item.completed" && String(event.itemId) === "call_auto_approved",
        );
        expect(autoApprovedCompleted?.type).toBe("item.completed");
        if (autoApprovedCompleted?.type === "item.completed") {
          expect(autoApprovedCompleted.payload.data).toMatchObject({
            autoReview: { decision: "approved", mode: "auto" },
          });
        }

        // 6. Turn 2 in Plan mode: cross_project_isolation still auto-approves plan.md; force_ask_hook asks.
        yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "plan it",
          attachments: [],
          interactionMode: "plan",
        });
        yield* agy.waitFor((events) => opened(events).length === 7);
        const planHookCard = opened(agy.events)[6]!;
        expect(planHookCard.payload).toMatchObject({
          reason: "Required by a force_ask hook: review plan write.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(planHookCard.requestId)),
          "decline",
        );
        yield* agy.waitFor((events) => completedTurns(events).length === 2);

        // Declining the hooked plan v2 write keeps v1 (auto-approved) rather than overwriting with v2.
        const proposedPlan = agy.events.find((event) => event.type === "turn.proposed.completed");
        expect(proposedPlan?.type).toBe("turn.proposed.completed");
        if (proposedPlan?.type === "turn.proposed.completed") {
          expect(proposedPlan.payload.planMarkdown).toBe("# Plan v1");
        }

        // Every approved wire answer used `allow` (`allow_once`), never `allow_always`.
        const wireAnswers = answers(yield* agy.frames());
        expect(wireAnswers).toHaveLength(10);
        expect(wireAnswers.slice(0, 9)).toEqual(
          Array.from({ length: 9 }, () => ({
            outcome: { outcome: "selected", optionId: "allow" },
          })),
        );
        expect(wireAnswers[9]).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "re-asks an open approval on a metadata-only strict update and refuses allow_always-only strict approvals",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("auto-review-edge-cases", undefined, "auto");
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });

        // 1. Initial ordinary card opens, then a metadata-only secure_mode tool_call_update
        // withdraws it and re-opens a strict card alongside the concurrent ordinary card.
        yield* agy.waitFor((events) => opened(events).length === 3);
        const [initialCard, card2, card3] = opened(agy.events);
        expect(initialCard?.payload).toMatchObject({
          reason: "Not auto-approved in Auto mode.",
          availableDecisions: ["cancel", "decline", "acceptForSession", "accept"],
        });
        const reaskedStrictCard = [card2!, card3!].find(
          (card) => card.payload.defaultToNo === true,
        )!;
        const concurrentPlainCard = [card2!, card3!].find(
          (card) => card.payload.defaultToNo !== true,
        )!;
        expect(reaskedStrictCard.payload).toMatchObject({
          reason: "Required by Secure mode: Late policy check.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline", "accept"],
        });
        // Granting the concurrent ordinary card must NOT resolve the late-escalated strict card.
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(concurrentPlainCard.requestId)),
          "acceptForSession",
        );
        yield* Effect.sleep("50 millis");
        expect(
          agy.events.some(
            (event) =>
              event.type === "request.resolved" &&
              String(event.requestId) === String(reaskedStrictCard.requestId),
          ),
        ).toBe(false);
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(reaskedStrictCard.requestId)),
          "accept",
        );

        // 2. Strict escalation with only allow_always + reject_once exposes only cancel/decline
        // and cancels a stale acceptForSession response rather than sending allow_always.
        yield* agy.waitFor((events) => opened(events).length === 4);
        const alwaysWithDenyCard = opened(agy.events)[3]!;
        expect(alwaysWithDenyCard.payload).toMatchObject({
          reason: "Required by Secure mode: No one-off option.",
          defaultToNo: true,
          availableDecisions: ["cancel", "decline"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(alwaysWithDenyCard.requestId)),
          "acceptForSession",
        );

        // 3. Strict escalation with only allow_always exposes only cancel and cancels stale grants.
        yield* agy.waitFor((events) => opened(events).length === 5);
        const alwaysOnlyCard = opened(agy.events)[4]!;
        expect(alwaysOnlyCard.payload).toMatchObject({
          reason: "Required by a force_ask hook: Always-only option.",
          defaultToNo: true,
          availableDecisions: ["cancel"],
        });
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(alwaysOnlyCard.requestId)),
          "acceptForSession",
        );

        yield* agy.waitFor((events) => completedTurns(events).length === 1);

        const wireAnswers = answers(yield* agy.frames());
        expect(wireAnswers).toEqual([
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "selected", optionId: "allow" } },
          { outcome: { outcome: "cancelled" } },
          { outcome: { outcome: "cancelled" } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("keeps proposed plan markdown when full-access approves a hooked plan write", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("auto-review-full-access-plan", undefined, "full-access");
      yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "plan it",
        attachments: [],
        interactionMode: "plan",
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(opened(agy.events)).toHaveLength(0);
      const proposedPlan = agy.events.find((event) => event.type === "turn.proposed.completed");
      expect(proposedPlan?.type).toBe("turn.proposed.completed");
      if (proposedPlan?.type === "turn.proposed.completed") {
        expect(proposedPlan.payload.planMarkdown).toBe("# Plan full-access");
      }
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  const opened = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
    events.filter((event) => event.type === "request.opened") as ReadonlyArray<
      Extract<ProviderRuntimeEvent, { type: "request.opened" }>
    >;
  const answers = (frames: ReadonlyArray<Record<string, unknown>>) =>
    frames.flatMap((frame) =>
      frame.result !== undefined && JSON.stringify(frame.result).includes("outcome")
        ? [frame.result]
        : [],
    );

  it.live("asks about a call named by its id alone with what the session knows of it", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("permission-partial", undefined, "approval-required");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => opened(events).length === 1);
      expect(opened(agy.events)[0]?.payload).toMatchObject({
        requestType: "exec_command_approval",
        detail: "rm -rf build",
      });
      yield* agy.adapter.respondToRequest(
        agy.threadId,
        ApprovalRequestId.make(String(opened(agy.events)[0]!.requestId)),
        "decline",
      );
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("withdraws an open approval when an update shows it is for something else", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("permission-reask", undefined, "approval-required");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => opened(events).length === 2);
      const [asked, reasked] = opened(agy.events);
      expect(asked?.payload.detail).toBe("MCP tool github · list_issues {}");
      expect(reasked?.payload).toMatchObject({
        requestType: "exec_command_approval",
        detail: "rm -rf build",
      });
      // The first card was closed unanswered, and can't be answered now.
      expect(
        agy.events.find(
          (event) => event.type === "request.resolved" && event.requestId === asked?.requestId,
        ),
      ).toMatchObject({ payload: { requestType: "exec_command_approval" } });
      const stale = yield* Effect.flip(
        agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(asked!.requestId)),
          "accept",
        ),
      );
      expect(stale.message).toContain("Unknown pending approval request");
      yield* agy.adapter.respondToRequest(
        agy.threadId,
        ApprovalRequestId.make(String(reasked!.requestId)),
        "decline",
      );
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(answers(yield* agy.frames())).toEqual([
        { outcome: { outcome: "selected", optionId: "deny" } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("asks again when only an open approval's edit text changes", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("permission-edit-changed", undefined, "approval-required");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => opened(events).length === 2);
      const [asked, reasked] = opened(agy.events);
      // Same title and path; the old card is closed and can't approve the new edit.
      expect(reasked?.payload.detail).toBe(asked?.payload.detail);
      expect(
        agy.events.some(
          (event) => event.type === "request.resolved" && event.requestId === asked?.requestId,
        ),
      ).toBe(true);
      const stale = yield* Effect.flip(
        agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(asked!.requestId)),
          "accept",
        ),
      );
      expect(stale.message).toContain("Unknown pending approval request");
      yield* agy.adapter.respondToRequest(
        agy.threadId,
        ApprovalRequestId.make(String(reasked!.requestId)),
        "decline",
      );
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(answers(yield* agy.frames())).toEqual([
        { outcome: { outcome: "selected", optionId: "deny" } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("publishes one native proposal from a completed Antigravity plan edit", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("plan-file-result");
      yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "Plan Amber Finch",
        attachments: [],
        interactionMode: "plan",
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      const proposals = agy.events.filter((event) => event.type === "turn.proposed.completed");
      expect(proposals).toHaveLength(1);
      expect(proposals[0]?.payload.planMarkdown).toBe(
        "# Amber Finch\n\nSort pear, apple and mango.",
      );
      expect(
        agy.events.some((event) => event.type === "item.completed" && event.itemId === "call_plan"),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "never counts the plan as a changed file, even with the profile inside the workspace",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy(
          "plan-file-result",
          undefined,
          "full-access",
          undefined,
          undefined,
          { cwd: "mock" },
        );
        yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "Plan Amber Finch",
          attachments: [],
          interactionMode: "plan",
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        const planItems = agy.events.filter(
          (event) =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.itemId === "call_plan",
        );
        expect(planItems.length).toBeGreaterThan(0);
        for (const event of planItems) {
          expect(JSON.stringify(event.payload)).not.toContain('"changes"');
        }
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("asks before writing another session's plan or a look-alike name", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("plan-file-foreign", undefined, "approval-required");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "plan", attachments: [] });
      for (let asked = 1; asked <= 2; asked += 1) {
        yield* agy.waitFor((events) => opened(events).length === asked);
        yield* agy.adapter.respondToRequest(
          agy.threadId,
          ApprovalRequestId.make(String(opened(agy.events)[asked - 1]!.requestId)),
          "decline",
        );
      }
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      // Both were asked about; only this session's own plan went through unasked.
      expect(opened(agy.events)).toHaveLength(2);
      expect(answers(yield* agy.frames())).toEqual([
        { outcome: { outcome: "selected", optionId: "deny" } },
        { outcome: { outcome: "selected", optionId: "deny" } },
        { outcome: { outcome: "selected", optionId: "allow" } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("approves only an edit of the plan file itself without asking", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("plan-file-permission", undefined, "approval-required");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "plan", attachments: [] });
      // The command naming the plan file is asked about.
      yield* agy.waitFor((events) => opened(events).length === 1);
      expect(opened(agy.events)[0]?.payload.requestType).toBe("exec_command_approval");
      yield* agy.adapter.respondToRequest(
        agy.threadId,
        ApprovalRequestId.make(String(opened(agy.events)[0]!.requestId)),
        "decline",
      );
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      // The plan edit was allowed with no card of its own.
      expect(opened(agy.events)).toHaveLength(1);
      expect(answers(yield* agy.frames())).toEqual([
        { outcome: { outcome: "selected", optionId: "deny" } },
        { outcome: { outcome: "selected", optionId: "allow" } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("classifies a call by what the agent sent, not by the bounded copy", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("mcp-lossy");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      // Bounding drops the trailing `Cwd`; the call still isn't the wrapper.
      expect(toolItem(agy.events, "call_lossy")?.payload.itemType).not.toBe("mcp_tool_call");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("stops showing a call as MCP once a later update names a file", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("mcp-then-location");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      const rows = agy.events.flatMap((event) =>
        (event.type === "item.updated" || event.type === "item.completed") &&
        String(event.itemId) === "call_wrapped"
          ? [event.payload]
          : [],
      );
      expect(rows[0]).toMatchObject({ itemType: "mcp_tool_call", title: "list_issues" });
      // The later, still-running update is shown at once, with no MCP label.
      expect(rows).toHaveLength(3);
      for (const row of rows.slice(1)) {
        expect(row?.itemType).toBe("command_execution");
        expect(row?.title).not.toBe("list_issues");
        expect(row?.detail ?? "").not.toContain("MCP tool");
      }
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("shows call_mcp_tool as the MCP tool, keeps a command's start, drops images", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("tools");
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "go", attachments: [] });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);

      expect(toolItem(agy.events, "call_mcp")?.payload).toMatchObject({
        itemType: "mcp_tool_call",
        title: "list_issues",
        data: { server: "github", tool: "list_issues", arguments: { repo: "x/y" } },
      });
      expect(toolItem(agy.events, "call_mcp")?.payload.data).not.toHaveProperty("item");

      const command = toolItem(agy.events, "call_long")?.payload.data as {
        command: string;
        item: { command: string; aggregatedOutput: string };
      };
      expect(command.command.startsWith("echo start")).toBe(true);
      expect(command.command.endsWith("[Command truncated]")).toBe(true);
      expect(command.command.length).toBeLessThanOrEqual(8_000 + "\n\n[Command truncated]".length);
      expect(command.item.aggregatedOutput.endsWith("tail")).toBe(true);
      expect(command.item.aggregatedOutput.length).toBeLessThan(8_100);

      const shot = toolItem(agy.events, "call_shot");
      expect(JSON.stringify(shot)).not.toContain("aGVsbG8=");
      expect(shot?.payload.data).toMatchObject({
        content: [{ type: "content", content: { type: "text", text: "Screenshot taken." } }],
      });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "sends images and audio inline, embeds videos, PDFs, and text on 1.5.27+, and falls back on 1.5.26",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const attachments: ReadonlyArray<ChatAttachment> = [
          { type: "image", id: "img-1", name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
          { type: "image", id: "gif-1", name: "anim.gif", mimeType: "image/gif", sizeBytes: 6 },
          {
            type: "file",
            kind: "pdf",
            id: "pdf-1",
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 9,
          },
          {
            type: "file",
            kind: "text",
            id: "txt-1",
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
          },
          {
            type: "file",
            kind: "other",
            id: "u16-1",
            name: "log.txt",
            mimeType: "text/plain; charset=utf-16",
            sizeBytes: 8,
          },
          {
            type: "file",
            kind: "other",
            id: "aud-1",
            name: "memo.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 3,
          },
          {
            type: "file",
            kind: "other",
            id: "vid-1",
            name: "demo.mp4",
            mimeType: "video/mp4",
            sizeBytes: 8,
          },
          {
            type: "file",
            kind: "other",
            id: "xls-1",
            name: "budget.xlsx",
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            sizeBytes: 2,
          },
        ];
        const bytes: Record<string, Uint8Array> = {
          "img-1": Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
          "gif-1": new TextEncoder().encode("GIF89a"),
          "pdf-1": new TextEncoder().encode("%PDF-1.7\n"),
          "txt-1": new TextEncoder().encode("hello"),
          // "hi!" in UTF-16LE with its byte order mark.
          "u16-1": Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00, 0x21, 0x00]),
          "aud-1": Uint8Array.from([1, 2, 3]),
          "vid-1": Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
          "xls-1": Uint8Array.from([0x50, 0x4b]),
        };
        for (const attachment of attachments) {
          const file = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment,
          })!;
          yield* Effect.promise(async () => {
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, bytes[attachment.id]!);
          });
        }
        const agy = yield* startAgy("simple");
        yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "look", attachments });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);

        const prompt = (yield* agy.frames()).find((frame) => frame.method === "session/prompt")
          ?.params as { prompt: ReadonlyArray<Record<string, unknown>> };
        const blocks = prompt.prompt;
        expect(blocks.map((block) => block.type)).toEqual([
          "text",
          "image",
          "image",
          "resource",
          "resource",
          "resource",
          "audio",
          "resource",
          "text",
        ]);
        expect(blocks[1]).toMatchObject({ mimeType: "image/png", data: "iVBORw==" });
        expect(blocks[2]).toMatchObject({
          mimeType: "image/gif",
          data: Buffer.from("GIF89a").toString("base64"),
        });
        expect(blocks[3]).toMatchObject({
          resource: {
            mimeType: "application/pdf",
            blob: Buffer.from("%PDF-1.7\n").toString("base64"),
          },
        });
        expect(String((blocks[3]!.resource as { uri?: unknown }).uri).startsWith("file://")).toBe(
          true,
        );
        expect(blocks[4]).toMatchObject({ resource: { mimeType: "text/plain", text: "hello" } });
        // The charset parameter is dropped; the byte order mark picks UTF-16.
        expect(blocks[5]).toMatchObject({ resource: { mimeType: "text/plain", text: "hi!" } });
        expect(blocks[6]).toMatchObject({ mimeType: "audio/mpeg", data: "AQID" });
        expect(blocks[7]).toMatchObject({
          resource: {
            mimeType: "video/mp4",
            blob: Buffer.from(bytes["vid-1"]!).toString("base64"),
          },
        });
        expect(blocks[8]).toMatchObject({ type: "text" });
        expect(String(blocks[8]!.text)).toContain('Attached file "budget.xlsx"');

        // On 1.5.26, PDFs stay resource links and videos stay file path notes.
        const agy1526 = yield* startAgy("simple", undefined, "full-access", undefined, undefined, {
          agentVersion: "1.5.26",
        });
        yield* agy1526.adapter.sendTurn({
          threadId: agy1526.threadId,
          input: "older",
          attachments: [attachments[2]!, attachments[6]!],
        });
        yield* agy1526.waitFor((events) => completedTurns(events).length === 1);
        const oldPrompt = (yield* agy1526.frames()).find(
          (frame) => frame.method === "session/prompt",
        )?.params as { prompt: ReadonlyArray<Record<string, unknown>> };
        expect(oldPrompt.prompt.map((block) => block.type)).toEqual([
          "text",
          "resource_link",
          "text",
        ]);
        expect(oldPrompt.prompt[1]).toMatchObject({
          name: "spec.pdf",
          mimeType: "application/pdf",
        });
        expect(String(oldPrompt.prompt[2]!.text)).toContain('Attached file "demo.mp4"');
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "recognizes Gemini Enterprise prepaid balance exhaustion as a refusal with no usageLimit",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "agy-prepaid-")));
        try {
          const outcome = antigravityTurnBehavior(dir).turnMachine!.outcome!;
          const watch = yield* outcome.watch("session-prepaid", "gemini-3.1-pro-high");
          const failure = yield* watch.check({
            error: {
              _tag: "AcpRequestError",
              code: -32603,
              errorMessage:
                'RESOURCE_EXHAUSTED (code 429): Your organization\'s prepaid balance is insufficient. {"reason": "QUOTA_EXHAUSTED"}',
            },
          });
          expect(failure).toEqual({
            errorMessage:
              "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
            failureCategory: "refusal",
          });
          expect(
            antigravityFailure({
              errorText: "Your organization's prepaid balance is insufficient.",
              stopReason: "refusal",
              nowMs: Date.now(),
            }),
          ).toEqual({
            errorMessage:
              "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
            failureCategory: "refusal",
          });
        } finally {
          yield* Effect.promise(() => rm(dir, { recursive: true, force: true }));
        }
      }),
  );

  it.live("recognizes rendered Antigravity error banners via isAntigravityErrorText", () =>
    Effect.sync(() => {
      expect(
        isAntigravityErrorText("⚠ NOT_FOUND (code 404): Requested entity was not found."),
      ).toBe(true);
      expect(
        isAntigravityErrorText("Error 429, Message: Quota exceeded, Status: RESOURCE_EXHAUSTED"),
      ).toBe(true);
      expect(isAntigravityErrorText("Your organization's prepaid balance is insufficient.")).toBe(
        true,
      );
      expect(isAntigravityErrorText("API error: the request failed.")).toBe(true);
      expect(isAntigravityErrorText("⚠ Backend temporarily unavailable")).toBe(true);
      expect(isAntigravityErrorText("Commit and open a PR")).toBe(false);
    }),
  );

  it.live(
    "suggests next message when an agent-started wake-up turn completes after a failed user turn",
    () =>
      Effect.gen(function* () {
        let sampledMessages: ReadonlyArray<{ readonly role: string; readonly text: string }> = [];
        const agy = yield* startAgy(
          "wake-after-error",
          undefined,
          "full-access",
          undefined,
          undefined,
          {
            promptSuggestions: {
              shouldSuggest: () => Effect.succeed(true),
              sample: ({ messages }) =>
                Effect.sync(() => {
                  sampledMessages = messages;
                  return "Commit and open a PR";
                }),
            },
          },
        );
        const { turnId: firstTurnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "implement the five fixes",
          attachments: [],
          suggestNextMessage: true,
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 2);
        const [firstCompleted, wakeCompleted] = completedTurns(agy.events);
        expect(firstCompleted?.turnId).toBe(firstTurnId);
        expect(firstCompleted?.payload.state).toBe("failed");
        expect(wakeCompleted?.turnId).not.toBe(firstTurnId);
        expect(wakeCompleted?.payload).toMatchObject({ state: "completed", stopReason: null });

        yield* agy.waitFor((events) =>
          events.some(
            (event) =>
              event.type === "turn.prompt-suggestion.updated" &&
              event.turnId === wakeCompleted?.turnId,
          ),
        );
        const suggestionEvent = agy.events.find(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" &&
            event.turnId === wakeCompleted?.turnId,
        );
        expect(suggestionEvent).toMatchObject({
          type: "turn.prompt-suggestion.updated",
          turnId: wakeCompleted?.turnId,
          payload: { suggestion: "Commit and open a PR" },
        });
        expect(sampledMessages.at(-1)?.text).toContain("All steps are complete");
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "does not suggest on an agent-started wake-up turn after a plan turn, unless steered by a person",
    () =>
      Effect.gen(function* () {
        let sampleCount = 0;
        const agy = yield* startAgy(
          "wake-steerable",
          undefined,
          "full-access",
          undefined,
          undefined,
          {
            promptSuggestions: {
              shouldSuggest: () => Effect.succeed(true),
              sample: () =>
                Effect.sync(() => {
                  sampleCount += 1;
                  return "Run the full test suite";
                }),
            },
          },
        );
        // First turn is ineligible (suggestNextMessage: false).
        const { turnId: firstTurnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "automated step",
          attachments: [],
          suggestNextMessage: false,
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(completedTurns(agy.events)[0]?.turnId).toBe(firstTurnId);

        // Wait for the agent-started wake-up turn to open.
        yield* agy.waitFor(
          (events) => events.filter((event) => event.type === "turn.started").length === 2,
        );
        const wakeTurnId = agy.events.filter((event) => event.type === "turn.started")[1]?.turnId;
        expect(wakeTurnId).toBeDefined();

        // A human steer restores suggestion eligibility for the running wake-up turn.
        yield* agy.adapter.steerTurn!({
          threadId: agy.threadId,
          expectedTurnId: wakeTurnId!,
          input: "also run lint",
          suggestNextMessage: true,
          suggestionReady: Effect.succeed(true),
        });
        yield* agy.waitFor((events) => completedTurns(events).length === 2);
        yield* agy.waitFor((events) =>
          events.some(
            (event) =>
              event.type === "turn.prompt-suggestion.updated" && event.turnId === wakeTurnId,
          ),
        );
        expect(sampleCount).toBe(1);
        expect(
          agy.events.find(
            (event) =>
              event.type === "turn.prompt-suggestion.updated" && event.turnId === wakeTurnId,
          ),
        ).toMatchObject({
          payload: { suggestion: "Run the full test suite" },
        });
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("does not suggest on an agent-started wake-up turn after a plan-mode turn", () =>
    Effect.gen(function* () {
      let sampleCount = 0;
      const agy = yield* startAgy(
        "wake-after-error",
        undefined,
        "full-access",
        undefined,
        undefined,
        {
          promptSuggestions: {
            shouldSuggest: () => Effect.succeed(true),
            sample: () =>
              Effect.sync(() => {
                sampleCount += 1;
                return "Should not run";
              }),
          },
        },
      );
      yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "draft a plan",
        attachments: [],
        interactionMode: "plan",
        suggestNextMessage: true,
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 2);
      yield* Effect.sleep("250 millis");
      expect(sampleCount).toBe(0);
      expect(agy.events.some((event) => event.type === "turn.prompt-suggestion.updated")).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );
});

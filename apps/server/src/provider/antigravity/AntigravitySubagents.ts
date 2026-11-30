/**
 * Antigravity's subagents and native swarm workers for the generic ACP core
 * (`AcpProviderDescriptor.subagents`).
 *
 * The agent launches a subagent with `invoke_subagent` (older builds:
 * `start_subagent`) or launches swarm workers with `swarm` (`action: "add"`),
 * each returning at once; the children work on and report to the parent's
 * inbox or the swarm board. ACP carries nothing more on released 1.5 builds,
 * so which child a call started, whether it reported/parked/was killed, its
 * model, and its steps come from the CLI's own records
 * (`AntigravityChildRecords`).
 *
 * @module provider/antigravity/AntigravitySubagents
 */
import * as Effect from "effect/Effect";

import type { AcpSubagentState, AcpSubagents } from "../acp/AcpProviderDescriptor.ts";
import type { AcpToolCallState } from "../acp/AcpRuntimeModel.ts";
import {
  antigravityChildLaunches,
  antigravityChildOf,
  antigravityChildrenOf,
  antigravityChildTranscript,
  antigravitySwarmAddLaunches,
  antigravitySwarmEntryId,
  readAntigravityChildren,
} from "./AntigravityChildRecords.ts";
import { identifyAntigravitySwarmToolCall } from "./AntigravityToolCalls.ts";

/** The titles a subagent launch arrives under, asked or auto-approved. */
const LAUNCH_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  // agy 1.5 titles an auto-approved call this way (T3 Code 43b37b6d3c).
  "Run invoke_subagent",
]);

/** Whether this tool call launches subagents or native swarm workers. */
export function isAntigravitySubagentLaunch(toolCall: AcpToolCallState): boolean {
  if (toolCall.data.antigravityIsMcp === true) return false;
  if (toolCall.kind !== undefined && toolCall.kind !== "other") return false;
  const swarm = identifyAntigravitySwarmToolCall(toolCall);
  if (swarm !== undefined) {
    return (
      swarm.tool === "swarm" &&
      swarm.action === "add" &&
      antigravitySwarmAddLaunches(toolCall.data.rawInput, toolCall.data.rawOutput) !== undefined
    );
  }
  return (
    toolCall.title !== undefined &&
    LAUNCH_TITLES.has(toolCall.title) &&
    antigravityChildLaunches(toolCall.data.rawInput) !== undefined
  );
}

/** The subagent hooks, reading the records in this instance's profile. */
export function antigravitySubagents(profileDir: string): AcpSubagents {
  return {
    launches: (toolCall) => {
      if (!isAntigravitySubagentLaunch(toolCall)) return undefined;
      const launches = antigravityChildLaunches(toolCall.data.rawInput, toolCall.data.rawOutput);
      if (launches === undefined) return undefined;
      if (
        launches.length > 1 &&
        identifyAntigravitySwarmToolCall(toolCall)?.tool === "swarm" &&
        launches.every((entry) => entry.memberName !== undefined)
      ) {
        return launches.map((entry) => ({
          role: entry.role,
          prompt: entry.prompt,
          ...(entry.model !== undefined ? { model: entry.model } : {}),
          entryId: antigravitySwarmEntryId(toolCall.toolCallId, entry.memberName!),
        }));
      }
      return launches.map((entry) => ({
        role: entry.role,
        prompt: entry.prompt,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
      }));
    },
    states: ({ sessionId, launchCallIds }) =>
      readAntigravityChildren(profileDir, sessionId).pipe(
        Effect.map((reading) => {
          if (!reading.available) return undefined;
          const states = new Map<string, AcpSubagentState>();
          for (const id of launchCallIds) {
            const child = antigravityChildOf(reading, id);
            if (child !== undefined) {
              states.set(id, {
                state: child.state,
                ...(child.report !== undefined ? { report: child.report } : {}),
                ...(child.launch.model !== undefined ? { model: child.launch.model } : {}),
                ...(child.parked === true ? { parked: true } : {}),
                runningCount: child.state === "working" ? 1 : 0,
                matchedCount: 1,
              });
              continue;
            }
            const batch = antigravityChildrenOf(reading, id);
            if (batch.length === 0) continue;
            const runningCount = batch.filter((entry) => entry.state === "working").length;
            const state: AcpSubagentState["state"] =
              runningCount > 0
                ? "working"
                : batch.every((entry) => entry.state === "killed")
                  ? "killed"
                  : "reported";
            const parked = runningCount === 0 && batch.some((entry) => entry.parked === true);
            states.set(id, {
              state,
              ...(parked ? { parked: true } : {}),
              runningCount,
              matchedCount: batch.length,
            });
          }
          return { byLaunch: states, complete: reading.unreadable === 0 };
        }),
      ),
    transcript: ({ sessionId, launchCallId }) =>
      antigravityChildTranscript(profileDir, sessionId, launchCallId).pipe(
        Effect.map((read) =>
          read === undefined
            ? undefined
            : {
                childId: read.child.conversationId,
                launch: read.child.launch,
                entries: read.entries,
                truncated: read.truncated,
              },
        ),
      ),
    unrecordedMessage:
      "Antigravity did not record which subagent this started, so its steps can't be shown.",
  };
}

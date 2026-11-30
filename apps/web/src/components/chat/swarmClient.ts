/**
 * Narrow RPC client for the Swarm view inside the Agents panel, keeping
 * rendering components decoupled from the environment runtime graph (and easy
 * to mock in browser tests).
 */
import type {
  EnvironmentId,
  ProviderSubagentTranscriptResult,
  SwarmReadStateResult,
  ThreadId,
} from "@threadlines/contracts";

import { requireEnvironmentConnection } from "../../environments/runtime/service";

export async function readSwarmState(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarmId?: string;
  readonly postLimit?: number;
  readonly aroundSeq?: number;
}): Promise<SwarmReadStateResult> {
  const connection = requireEnvironmentConnection(input.environmentId);
  return await connection.client.server.readSwarmState({
    threadId: input.threadId,
    ...(input.swarmId !== undefined ? { swarmId: input.swarmId } : {}),
    ...(input.postLimit !== undefined ? { postLimit: input.postLimit } : {}),
    ...(input.aroundSeq !== undefined ? { aroundSeq: input.aroundSeq } : {}),
  });
}

export async function readSwarmMemberTranscriptPage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarmId: string;
  readonly memberId: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly fromEnd?: boolean;
}): Promise<ProviderSubagentTranscriptResult> {
  const connection = requireEnvironmentConnection(input.environmentId);
  return await connection.client.server.readSwarmMemberTranscript({
    threadId: input.threadId,
    swarmId: input.swarmId,
    memberId: input.memberId,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
  });
}

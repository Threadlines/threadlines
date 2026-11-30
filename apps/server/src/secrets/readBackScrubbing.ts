/**
 * Provider text read straight from a provider's files or live state for the
 * app, with saved keys hidden (docs/design/secret-scrubbing.md, "Provider
 * text read back for an app"). Only the fields a person reads are scrubbed:
 * ids, cursors and status words go back as they are, so a key that happens
 * to equal one can't break a reply's schema or an import that sends the id
 * back.
 */
import type {
  ProviderExternalThreadCandidate,
  ProviderExternalThreadListResult,
  ProviderExternalThreadSnapshot,
  ProviderSubagentTranscriptResult,
  SwarmBoardPost,
  SwarmOverview,
  SwarmOverviewRef,
  SwarmSnapshot,
  WorkflowReadRunFileResult,
} from "@threadlines/contracts";

import type { SecretScrubberShape } from "./SecretScrubber.ts";

type TextScrubber = Pick<SecretScrubberShape, "scrubText">;

const text = (scrubber: TextScrubber, value: string) => scrubber.scrubText(value).text;
const optionalText = <T extends string | null | undefined>(scrubber: TextScrubber, value: T): T =>
  (typeof value === "string" ? text(scrubber, value) : value) as T;

/** A subagent's or a workflow agent's transcript: what it said, ran and printed. */
export const scrubTranscript = (
  scrubber: TextScrubber,
  result: ProviderSubagentTranscriptResult,
): ProviderSubagentTranscriptResult => ({
  ...result,
  entries: result.entries.map((entry) => ({
    ...entry,
    text: text(scrubber, entry.text),
    toolUses: entry.toolUses.map((use) => ({
      ...use,
      summary: text(scrubber, use.summary),
      ...(use.description !== undefined ? { description: text(scrubber, use.description) } : {}),
    })),
    ...(entry.outputPreview !== undefined
      ? { outputPreview: text(scrubber, entry.outputPreview) }
      : {}),
  })),
  ...(result.agent !== undefined
    ? {
        agent: {
          ...result.agent,
          ...(result.agent.description !== undefined
            ? { description: text(scrubber, result.agent.description) }
            : {}),
          ...(result.agent.agentType !== undefined
            ? { agentType: text(scrubber, result.agent.agentType) }
            : {}),
          ...(result.agent.model !== undefined
            ? { model: text(scrubber, result.agent.model) }
            : {}),
        },
      }
    : {}),
});

/** A session from outside Threadlines, as listed: its name and preview. */
const scrubCandidate = (
  scrubber: TextScrubber,
  candidate: ProviderExternalThreadCandidate,
): ProviderExternalThreadCandidate => ({
  ...candidate,
  name: optionalText(scrubber, candidate.name),
  preview: text(scrubber, candidate.preview),
});

export const scrubExternalThreadList = (
  scrubber: TextScrubber,
  result: ProviderExternalThreadListResult,
): ProviderExternalThreadListResult => ({
  ...result,
  data: result.data.map((candidate) => scrubCandidate(scrubber, candidate)),
});

/** A session from outside Threadlines, read to import: its name, preview and messages. */
export const scrubExternalThreadSnapshot = (
  scrubber: TextScrubber,
  snapshot: ProviderExternalThreadSnapshot,
): ProviderExternalThreadSnapshot => ({
  ...snapshot,
  candidate: scrubCandidate(scrubber, snapshot.candidate),
  messages: snapshot.messages.map((message) => ({
    ...message,
    text: text(scrubber, message.text),
  })),
});

/** A workflow run's script or result: its text, error and logged lines. */
export const scrubWorkflowRunFile = (
  scrubber: TextScrubber,
  result: WorkflowReadRunFileResult,
): WorkflowReadRunFileResult => ({
  ...result,
  text: optionalText(scrubber, result.text),
  ...(result.error !== undefined ? { error: text(scrubber, result.error) } : {}),
  ...(result.logs !== undefined ? { logs: result.logs.map((line) => text(scrubber, line)) } : {}),
});

const SWARM_PREVIEW_MAX_CHARS = 180;

const nonEmptyScrubbed = (scrubber: TextScrubber, value: string): string => {
  const cleaned = text(scrubber, value).trim();
  return cleaned.length > 0 ? cleaned : "[redacted]";
};

/** Scrubs first, then shortens so a secret straddling the clip boundary never leaks a fragment. */
const scrubAndClipPreview = (
  scrubber: TextScrubber,
  value: string | undefined,
): string | undefined => {
  if (value === undefined) return undefined;
  const cleaned = text(scrubber, value).trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= SWARM_PREVIEW_MAX_CHARS) return cleaned;
  return `${cleaned.slice(0, SWARM_PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
};

const scrubSwarmPost = (scrubber: TextScrubber, post: SwarmBoardPost): SwarmBoardPost => ({
  ...post,
  agent: nonEmptyScrubbed(scrubber, post.agent),
  channel: nonEmptyScrubbed(scrubber, post.channel),
  text: text(scrubber, post.text),
  ...(post.time !== undefined ? { time: nonEmptyScrubbed(scrubber, post.time) } : {}),
  ...(post.kind !== undefined ? { kind: nonEmptyScrubbed(scrubber, post.kind) } : {}),
  mentions: post.mentions.map((mention) => ({
    ...mention,
    label: nonEmptyScrubbed(scrubber, mention.label),
  })),
});

const scrubSwarmRef = (scrubber: TextScrubber, ref: SwarmOverviewRef): SwarmOverviewRef =>
  ref.kind === "member"
    ? { ...ref, memberLabel: nonEmptyScrubbed(scrubber, ref.memberLabel) }
    : ref;

const scrubSwarmOverview = (scrubber: TextScrubber, overview: SwarmOverview): SwarmOverview => ({
  ...overview,
  ...(overview.updatedAt !== undefined
    ? { updatedAt: nonEmptyScrubbed(scrubber, overview.updatedAt) }
    : {}),
  ...(overview.headline !== undefined
    ? { headline: nonEmptyScrubbed(scrubber, overview.headline) }
    : {}),
  ...(overview.phase !== undefined
    ? { phase: { ...overview.phase, label: nonEmptyScrubbed(scrubber, overview.phase.label) } }
    : {}),
  attention: overview.attention.map((item) => ({
    ...item,
    id: nonEmptyScrubbed(scrubber, item.id),
    title: nonEmptyScrubbed(scrubber, item.title),
    ...(item.why !== undefined ? { why: nonEmptyScrubbed(scrubber, item.why) } : {}),
    refs: item.refs.map((ref) => scrubSwarmRef(scrubber, ref)),
  })),
  workstreams: overview.workstreams.map((stream) => ({
    ...stream,
    id: nonEmptyScrubbed(scrubber, stream.id),
    title: nonEmptyScrubbed(scrubber, stream.title),
    owners: stream.owners.map((owner) => ({
      ...owner,
      label: nonEmptyScrubbed(scrubber, owner.label),
    })),
    ...(stream.note !== undefined ? { note: nonEmptyScrubbed(scrubber, stream.note) } : {}),
    refs: stream.refs.map((ref) => scrubSwarmRef(scrubber, ref)),
  })),
  milestones: overview.milestones.map((item) => ({
    ...item,
    id: nonEmptyScrubbed(scrubber, item.id),
    text: nonEmptyScrubbed(scrubber, item.text),
    refs: item.refs.map((ref) => scrubSwarmRef(scrubber, ref)),
  })),
  risks: overview.risks.map((item) => ({
    ...item,
    id: nonEmptyScrubbed(scrubber, item.id),
    text: nonEmptyScrubbed(scrubber, item.text),
    refs: item.refs.map((ref) => scrubSwarmRef(scrubber, ref)),
  })),
});

/** A native swarm snapshot: scrubs every display label and prose field before leaving the server. */
export const scrubSwarmSnapshot = (
  scrubber: TextScrubber,
  snapshot: SwarmSnapshot,
): SwarmSnapshot => ({
  ...snapshot,
  ...(snapshot.title !== undefined ? { title: nonEmptyScrubbed(scrubber, snapshot.title) } : {}),
  ...(snapshot.coordinatorName !== undefined
    ? { coordinatorName: nonEmptyScrubbed(scrubber, snapshot.coordinatorName) }
    : {}),
  members: snapshot.members.map((member) => {
    const latestActivity = scrubAndClipPreview(scrubber, member.latestActivity);
    const lastError = scrubAndClipPreview(scrubber, member.lastError);
    return {
      ...member,
      name: nonEmptyScrubbed(scrubber, member.name),
      role: nonEmptyScrubbed(scrubber, member.role),
      ...(member.model !== undefined ? { model: nonEmptyScrubbed(scrubber, member.model) } : {}),
      ...(member.wakeMode !== undefined
        ? { wakeMode: nonEmptyScrubbed(scrubber, member.wakeMode) }
        : {}),
      ...(member.workspace !== undefined
        ? { workspace: nonEmptyScrubbed(scrubber, member.workspace) }
        : {}),
      ...(latestActivity !== undefined ? { latestActivity } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }),
  channels: snapshot.channels.map((channel) => ({
    ...channel,
    label: nonEmptyScrubbed(scrubber, channel.label),
  })),
  posts: snapshot.posts.map((post) => scrubSwarmPost(scrubber, post)),
  ...(snapshot.targetPost !== undefined
    ? { targetPost: scrubSwarmPost(scrubber, snapshot.targetPost) }
    : {}),
  ...(snapshot.overview !== undefined
    ? { overview: scrubSwarmOverview(scrubber, snapshot.overview) }
    : {}),
  ...(snapshot.updatedAt !== undefined
    ? { updatedAt: nonEmptyScrubbed(scrubber, snapshot.updatedAt) }
    : {}),
});

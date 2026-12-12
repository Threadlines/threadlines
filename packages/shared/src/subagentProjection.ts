import {
  isProviderDriverKind,
  isProviderInstanceId,
  type OrchestrationSubagent,
  type OrchestrationSubagentSettingProvenance,
  type OrchestrationSubagentStatus,
  type OrchestrationThreadActivity,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type TurnId,
} from "@threadlines/contracts";
import {
  claudeSubagentActivityItem,
  claudeSubagentNotificationTaskId,
  isClaudeAgentTaskPayload,
  isClaudeSubagentToolName,
  isSpawnAgentTool,
  normalizeStatusToken,
} from "./claudeSubagentActivity.ts";
import { isRootAgentPath } from "./subagentPath.ts";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return typeof value === "object" && value !== null ? (value as UnknownRecord) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function driverKind(value: unknown): ProviderDriverKind | null {
  const kind = text(value);
  return kind !== null && isProviderDriverKind(kind) ? kind : null;
}

function instanceId(value: unknown): ProviderInstanceId | null {
  const id = text(value);
  return id !== null && isProviderInstanceId(id) ? id : null;
}

/** Who runs an agent, as three independent facts: the provider its launcher
 *  named, and the provider and instance of the session that reported it. Each
 *  merges on its own like any other field, so none can displace another. */
interface SubagentProviderFields {
  readonly agentProvider?: ProviderDriverKind | null;
  readonly sessionProvider?: ProviderDriverKind | null;
  readonly sessionProviderInstanceId?: ProviderInstanceId | null;
}

/** The session stamp ProviderActivityProjection puts on the activities the
 *  roster is built from. */
function sessionProviderFields(payload: UnknownRecord | null): SubagentProviderFields {
  return {
    sessionProvider: driverKind(payload?.sessionProvider),
    sessionProviderInstanceId: instanceId(payload?.sessionProviderInstanceId),
  };
}

/** The three as object spreads, so an unknown one stays absent instead of
 *  becoming `undefined` under exact optional property types. */
function providerFields(input: {
  readonly agentProvider: ProviderDriverKind | null;
  readonly sessionProvider: ProviderDriverKind | null;
  readonly sessionProviderInstanceId: ProviderInstanceId | null;
}): Pick<OrchestrationSubagent, "agentProvider" | "sessionProvider" | "sessionProviderInstanceId"> {
  return {
    ...(input.agentProvider === null ? {} : { agentProvider: input.agentProvider }),
    ...(input.sessionProvider === null ? {} : { sessionProvider: input.sessionProvider }),
    ...(input.sessionProviderInstanceId === null
      ? {}
      : { sessionProviderInstanceId: input.sessionProviderInstanceId }),
  };
}

function settingProvenance(value: unknown): OrchestrationSubagentSettingProvenance | null {
  return value === "explicit" || value === "inherited" || value === "provider" ? value : null;
}

function explicitStatus(value: unknown): OrchestrationSubagentStatus | null {
  return value === "starting" ||
    value === "running" ||
    value === "waiting" ||
    value === "completed" ||
    value === "failed" ||
    value === "interrupted"
    ? value
    : null;
}

/** Provider spellings for a child's own state, shared with activity replay. */
export function reportedSubagentStatus(value: string | null): OrchestrationSubagentStatus | null {
  const status = normalizeStatusToken(value);
  if (status === "pendinginit" || status === "pending") return "starting";
  if (status === "notfound" || status === "errored" || status === "error") return "failed";
  if (status === "shutdown" || status === "done") return "completed";
  if (status === "cancelled" || status === "canceled") return "interrupted";
  return explicitStatus(status);
}

// The parent can poll several ids at once. Only a reported child state
// establishes that a helper exists or tells us whether it needs input.
export function isSubagentWaitPoll(tool: string | null, agentState: string | null): boolean {
  return tool?.toLowerCase() === "wait" && reportedSubagentStatus(agentState) === null;
}

function lifecycleStatus(input: {
  readonly tool: string | null;
  readonly nativeKind: string | null;
  readonly itemStatus: string | null;
  readonly agentState: string | null;
}): OrchestrationSubagentStatus {
  const status = reportedSubagentStatus(input.agentState ?? input.itemStatus);
  if (status && status !== "running" && status !== "starting") return status;
  // Codex 0.150 ends an agent with kind "completed" (clean) or the
  // interruptAgent tool (stopped), alongside the older interrupted/closeAgent.
  if (input.nativeKind === "completed") return "completed";
  if (
    input.nativeKind === "interrupted" ||
    input.tool === "closeAgent" ||
    input.tool === "interruptAgent"
  ) {
    return "interrupted";
  }
  return input.nativeKind === "started" ? "starting" : (status ?? "running");
}

function parentPath(agentPath: string | null): string | null {
  if (!agentPath) return null;
  const segments = agentPath.split("/").filter(Boolean);
  return segments.length > 2 ? `/${segments.slice(0, -1).join("/")}` : null;
}

/** The optional flag as an object spread, so an unknown value stays absent
 *  instead of becoming `undefined` under exact optional property types. */
function backgroundedField(
  value: boolean | undefined,
): { readonly isBackgrounded: boolean } | Record<never, never> {
  return value === undefined ? {} : { isBackgrounded: value };
}

function treeDepth(agentPath: string | null): number {
  return Math.max(0, (agentPath?.split("/").filter(Boolean).length ?? 1) - 2);
}

interface SubagentPatch extends SubagentProviderFields {
  readonly id: string;
  readonly agentThreadId?: string | null;
  readonly parentAgentThreadId?: string | null;
  readonly spawnCallId?: string | null;
  readonly transcriptAgentId?: string | null;
  readonly turnId?: TurnId | null;
  readonly agentPath?: string | null;
  readonly parentAgentPath?: string | null;
  readonly treeDepth?: number;
  readonly isBackgrounded?: boolean;
  readonly nickname?: string | null;
  readonly role?: string | null;
  readonly objective?: string | null;
  readonly status?: OrchestrationSubagentStatus;
  readonly requestedModel?: string | null;
  readonly resolvedModel?: string | null;
  readonly reasoningEffort?: string | null;
  readonly modelProvenance?: OrchestrationSubagentSettingProvenance | null;
  readonly reasoningEffortProvenance?: OrchestrationSubagentSettingProvenance | null;
  readonly resultBody?: string | null;
  readonly resultCreatedAt?: string | null;
  readonly resultEventSequence?: number | undefined;
  readonly liveEventSequence?: number | undefined;
  /** Task id of the notification a replayed agent result was built from. */
  readonly notificationTaskId?: string | null;
  /** False when the patch relays something the agent said rather than where
   *  its run stands, so a status that is not final cannot revive a settled
   *  agent. */
  readonly canReopen?: boolean;
}

function metadataPatch(activity: OrchestrationThreadActivity): SubagentPatch | null {
  if (activity.kind !== "subagent.metadata") return null;
  const payload = record(activity.payload);
  if (!payload) return null;
  const agentThreadId = text(payload.agentThreadId);
  const spawnCallId = text(payload.spawnCallId) ?? text(payload.callId);
  const id = agentThreadId ?? (spawnCallId ? `pending:${spawnCallId}` : null);
  if (!id) return null;
  const agentPath = text(payload.agentPath);
  const modelSource = settingProvenance(payload.modelSource ?? payload.modelProvenance);
  const effortSource = settingProvenance(
    payload.reasoningEffortSource ?? payload.reasoningEffortProvenance,
  );
  const model = text(payload.model);
  const status = explicitStatus(payload.status);
  const depth = integer(payload.treeDepth) ?? (agentPath === null ? null : treeDepth(agentPath));
  return {
    id,
    agentThreadId,
    parentAgentThreadId: text(payload.parentAgentThreadId),
    spawnCallId,
    transcriptAgentId: text(payload.transcriptAgentId),
    turnId: (text(payload.turnId) as TurnId | null) ?? activity.turnId,
    agentPath,
    parentAgentPath: text(payload.parentAgentPath) ?? parentPath(agentPath),
    // Only a payload that knows the depth may set it: a metadata update about
    // something else (a move to the background) must not reset it to 0.
    ...(depth === null ? {} : { treeDepth: depth }),
    ...backgroundedField(
      typeof payload.isBackgrounded === "boolean" ? payload.isBackgrounded : undefined,
    ),
    agentProvider: driverKind(payload.agentProvider),
    ...sessionProviderFields(payload),
    nickname: text(payload.nickname) ?? text(payload.agentNickname),
    role: text(payload.role) ?? text(payload.agentRole) ?? text(payload.taskName),
    objective: text(payload.objective) ?? text(payload.prompt),
    ...(status === null ? {} : { status }),
    requestedModel:
      text(payload.requestedModel) ??
      (modelSource === "explicit" || modelSource === "inherited" ? model : null),
    resolvedModel: text(payload.resolvedModel) ?? (modelSource === "provider" ? model : null),
    reasoningEffort: text(payload.reasoningEffort),
    modelProvenance: modelSource === "explicit" || modelSource === "inherited" ? modelSource : null,
    reasoningEffortProvenance: effortSource,
    resultBody: typeof payload.resultBody === "string" ? payload.resultBody : null,
    resultCreatedAt:
      text(payload.resultCreatedAt) ?? (text(payload.resultBody) ? activity.createdAt : null),
  };
}

function collabPatches(activity: OrchestrationThreadActivity): SubagentPatch[] {
  const payload = record(activity.payload);
  if (text(payload?.itemType) !== "collab_agent_tool_call") return [];
  const data = record(payload?.data);
  const nativeItem = record(data?.item);
  // Claude's Agent/Task tool rows carry no nested item; the shared shaper
  // reconstructs the same collab item the Codex driver emits natively.
  const claudeToolRow = nativeItem === null;
  const item =
    nativeItem ??
    (payload
      ? claudeSubagentActivityItem({
          activityId: activity.id,
          activityKind: activity.kind,
          payload,
          data,
        })
      : null);
  if (!item) return [];
  // Older adapters fabricated "running" for this notification, including
  // messages to finished agents. Ignore it when replaying those saved rows too.
  if (item.type === "subAgentActivity" && item.kind === "interacted") return [];
  if (isRootAgentPath(text(item.agentPath))) return [];
  const tool = text(item.tool);
  const nativeAgentId = text(item.agentThreadId);
  const receivers = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.map(text).filter((value): value is string => value !== null)
    : [];
  const states = record(item.agentsStates);
  const stateAgentIds = states ? Object.keys(states) : [];
  const agentIds = [
    ...new Set([...(nativeAgentId ? [nativeAgentId] : []), ...receivers, ...stateAgentIds]),
  ];
  const spawnCallId =
    isSpawnAgentTool(tool) || isClaudeSubagentToolName(tool)
      ? (text(item.id) ?? text(data?.itemId) ?? text(payload?.toolCallId))
      : null;
  const ids =
    agentIds.length > 0
      ? agentIds
      : tool === "spawnAgent" && spawnCallId
        ? [`pending:${spawnCallId}`]
        : [];
  const agentPath = text(item.agentPath);
  // A collab item's model and effort are the ones its launcher asked for,
  // unless the item names another source: Codex's native agent activity
  // reports what it resolved when it created the agent.
  const model = text(item.model);
  const modelSource = model ? (settingProvenance(item.modelSource) ?? "explicit") : null;
  const requestedModel = modelSource === "provider" ? null : model;
  const reasoningEffort = text(item.reasoningEffort);
  const reasoningEffortSource = reasoningEffort
    ? (settingProvenance(item.reasoningEffortSource) ?? "explicit")
    : null;
  const notificationTaskId = claudeSubagentNotificationTaskId(data);
  const itemStatus = text(item.status) ?? text(payload?.status);
  return ids.flatMap<SubagentPatch>((id) => {
    const state = record(states?.[id]);
    const agentState = text(state?.status);
    if (isSubagentWaitPoll(tool, agentState)) return [];
    return {
      id,
      agentThreadId: id.startsWith("pending:") ? null : id,
      parentAgentThreadId: text(item.parentAgentThreadId),
      spawnCallId,
      // A Claude tool row names the agent by its spawn call, but Claude names
      // the agent's transcript (and its later runs) by the task id, which only
      // the task stream carries. Overwriting that link with the call id would
      // leave a resumed agent's run matching no row.
      transcriptAgentId: claudeToolRow || id.startsWith("pending:") ? null : id,
      turnId: activity.turnId,
      agentPath,
      parentAgentPath: parentPath(agentPath),
      treeDepth: treeDepth(agentPath),
      ...sessionProviderFields(payload),
      nickname: text(item.agentNickname) ?? text(item.agent_nickname) ?? text(item.nickname),
      role: text(item.agentRole) ?? text(item.role),
      objective: text(item.prompt),
      status: lifecycleStatus({
        tool,
        nativeKind: text(item.kind),
        itemStatus,
        agentState,
      }),
      requestedModel,
      resolvedModel: text(item.resolvedModel) ?? (modelSource === "provider" ? model : null),
      reasoningEffort,
      // Like metadataPatch: model provenance describes the requested model.
      modelProvenance: modelSource === "provider" ? null : modelSource,
      reasoningEffortProvenance: reasoningEffortSource,
      resultBody: text(state?.message),
      resultCreatedAt: text(state?.message) ? activity.createdAt : null,
      ...(text(data?.subagentLiveText) && activity.eventSequence !== undefined
        ? { liveEventSequence: activity.eventSequence }
        : {}),
      notificationTaskId,
      // A forwarded message says the agent spoke, not that it runs: Claude
      // keeps forwarding an agent's messages under its spawn call after the
      // run settles (its last words, an API error among them, can land a beat
      // after the task completes). Only the task stream can say a settled
      // agent runs again (reopenResumedAgentRun).
      ...(claudeToolRow && text(data?.subagentLiveText) ? { canReopen: false } : {}),
    };
  });
}

function mergeValue<T>(incoming: T | null | undefined, current: T | null): T | null {
  return incoming ?? current;
}

/** The patch's status wins, except that a patch which cannot reopen leaves a
 *  settled row settled when its own status is not final. */
function mergedStatus(
  current: OrchestrationSubagent | undefined,
  patch: SubagentPatch,
): OrchestrationSubagentStatus {
  if (patch.status === undefined) return current?.status ?? "starting";
  if (
    patch.canReopen === false &&
    current !== undefined &&
    isSettledStatus(current.status) &&
    !isSettledStatus(patch.status)
  ) {
    return current.status;
  }
  return patch.status;
}

function mergeSubagent(
  current: OrchestrationSubagent | undefined,
  patch: SubagentPatch,
  activity: OrchestrationThreadActivity,
): OrchestrationSubagent {
  const resultIsNew =
    patch.resultBody !== null &&
    patch.resultBody !== undefined &&
    (activity.kind !== "subagent.metadata" || patch.resultBody !== current?.resultBody);
  const resultEventSequence =
    patch.resultEventSequence ??
    (resultIsNew ? activity.eventSequence : current?.resultEventSequence);
  const liveEventSequence = patch.liveEventSequence ?? current?.liveEventSequence;
  return {
    id: patch.agentThreadId ?? current?.agentThreadId ?? patch.id,
    agentThreadId: mergeValue(patch.agentThreadId, current?.agentThreadId ?? null),
    parentAgentThreadId: mergeValue(
      patch.parentAgentThreadId,
      current?.parentAgentThreadId ?? null,
    ),
    spawnCallId: mergeValue(patch.spawnCallId, current?.spawnCallId ?? null),
    transcriptAgentId: mergeValue(patch.transcriptAgentId, current?.transcriptAgentId ?? null),
    turnId: mergeValue(patch.turnId, current?.turnId ?? null),
    agentPath: mergeValue(patch.agentPath, current?.agentPath ?? null),
    parentAgentPath: mergeValue(patch.parentAgentPath, current?.parentAgentPath ?? null),
    treeDepth: patch.treeDepth ?? current?.treeDepth ?? 0,
    ...backgroundedField(patch.isBackgrounded ?? current?.isBackgrounded),
    ...providerFields({
      agentProvider: mergeValue(patch.agentProvider, current?.agentProvider ?? null),
      sessionProvider: mergeValue(patch.sessionProvider, current?.sessionProvider ?? null),
      sessionProviderInstanceId: mergeValue(
        patch.sessionProviderInstanceId,
        current?.sessionProviderInstanceId ?? null,
      ),
    }),
    nickname: mergeValue(patch.nickname, current?.nickname ?? null),
    role: mergeValue(patch.role, current?.role ?? null),
    objective: mergeValue(patch.objective, current?.objective ?? null),
    status: mergedStatus(current, patch),
    requestedModel: mergeValue(patch.requestedModel, current?.requestedModel ?? null),
    resolvedModel: mergeValue(patch.resolvedModel, current?.resolvedModel ?? null),
    reasoningEffort: mergeValue(patch.reasoningEffort, current?.reasoningEffort ?? null),
    modelProvenance: mergeValue(patch.modelProvenance, current?.modelProvenance ?? null),
    reasoningEffortProvenance: mergeValue(
      patch.reasoningEffortProvenance,
      current?.reasoningEffortProvenance ?? null,
    ),
    resultBody: mergeValue(patch.resultBody, current?.resultBody ?? null),
    resultCreatedAt:
      activity.kind === "subagent.metadata" && !resultIsNew
        ? (current?.resultCreatedAt ?? null)
        : mergeValue(patch.resultCreatedAt, current?.resultCreatedAt ?? null),
    ...(resultEventSequence !== undefined ? { resultEventSequence } : {}),
    ...(liveEventSequence !== undefined ? { liveEventSequence } : {}),
    createdAt: current?.createdAt ?? activity.createdAt,
    updatedAt: activity.createdAt,
  };
}

/** Settles a spawned agent's status from a task.completed activity that links
 *  back via toolUseId (the spawn call id doubles as the agent id for Claude).
 *  Update-only: background command tasks share the activity kind, so a
 *  completion that matches no known agent must not invent a roster row. */
function settleTaskCompletion(
  current: ReadonlyArray<OrchestrationSubagent>,
  activity: OrchestrationThreadActivity,
): ReadonlyArray<OrchestrationSubagent> {
  const payload = record(activity.payload);
  const toolUseId = text(payload?.toolUseId);
  // A completion synthesized after a session restart carries only the taskId;
  // the transcript link learned from the task stream is what still names the
  // agent then.
  const taskId = text(payload?.taskId);
  if (!toolUseId && !taskId) return current;
  const index = current.findIndex(
    (entry) =>
      (toolUseId !== null &&
        (entry.agentThreadId === toolUseId ||
          entry.spawnCallId === toolUseId ||
          entry.id === toolUseId)) ||
      (taskId !== null && entry.transcriptAgentId === taskId),
  );
  const existing = index >= 0 ? current[index] : undefined;
  if (!existing) return current;
  const rawStatus = text(payload?.status);
  const status: OrchestrationSubagentStatus =
    rawStatus === "failed" ? "failed" : rawStatus === "stopped" ? "interrupted" : "completed";
  if (existing.status === status && existing.updatedAt >= activity.createdAt) return current;
  const next = [...current];
  next[index] = { ...existing, status, updatedAt: activity.createdAt };
  return next;
}

function isSettledStatus(status: OrchestrationSubagentStatus): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}

/** Re-opens a settled agent's row when its task reports work again.
 *
 *  A background agent the model revives (Claude's `SendMessage`) runs again
 *  under its original task id but under the tool call that resumed it, and a
 *  provider session that restarted since the spawn remembers neither — the
 *  transcript link the task stream established is what still names the agent.
 *  Codex has no equivalent resume call, and its children report through collab
 *  items rather than this task stream, so nothing here applies to it.
 *
 *  Update-only, and only for a row that already settled: a task matching no
 *  known agent must not invent a roster row, and a live agent must not have its
 *  spawn turn rewritten by its own progress. A task edge older than the row's
 *  settlement is from the run that ended, delivered late or again (a client
 *  re-reading events its snapshot already folded), so it reopens nothing. */
function reopenResumedAgentRun(
  current: ReadonlyArray<OrchestrationSubagent>,
  activity: OrchestrationThreadActivity,
): ReadonlyArray<OrchestrationSubagent> {
  const payload = record(activity.payload);
  if (!isClaudeAgentTaskPayload(payload)) return current;
  const taskId = text(payload?.taskId);
  const toolUseId = text(payload?.toolUseId);
  const index = current.findIndex(
    (entry) =>
      (taskId !== null && entry.transcriptAgentId === taskId) ||
      (toolUseId !== null &&
        (entry.agentThreadId === toolUseId ||
          entry.spawnCallId === toolUseId ||
          entry.id === toolUseId)),
  );
  const existing = index >= 0 ? current[index] : undefined;
  if (!existing || !isSettledStatus(existing.status) || activity.createdAt < existing.updatedAt) {
    return current;
  }
  const next = [...current];
  next[index] = {
    ...existing,
    status: "running",
    turnId: activity.turnId ?? existing.turnId,
    updatedAt: activity.createdAt,
  };
  return next;
}

/** Claude addresses an agent's on-disk transcript by the task id it reports on
 *  the task stream, not by the spawning tool_use id this roster is keyed by.
 *  The task stream is the only place the two are linked, so the link is folded
 *  in here. Update-only for the same reason completions are: background
 *  command tasks share these activity kinds and must not become roster rows. */
function linkTaskTranscript(
  current: ReadonlyArray<OrchestrationSubagent>,
  activity: OrchestrationThreadActivity,
): ReadonlyArray<OrchestrationSubagent> {
  const payload = record(activity.payload);
  const taskId = text(payload?.taskId);
  const toolUseId = text(payload?.toolUseId);
  if (!taskId || !toolUseId) return current;
  const index = current.findIndex(
    (entry) =>
      entry.agentThreadId === toolUseId ||
      entry.spawnCallId === toolUseId ||
      entry.id === toolUseId,
  );
  const existing = index >= 0 ? current[index] : undefined;
  if (!existing || existing.transcriptAgentId === taskId) return current;
  const next = [...current];
  next[index] = { ...existing, transcriptAgentId: taskId };
  return next;
}

/** Whether an activity can change a thread's subagent roster. */
export function activityMayAffectSubagents(
  activity: Pick<OrchestrationThreadActivity, "kind" | "payload">,
): boolean {
  if (
    activity.kind === "task.started" ||
    activity.kind === "task.progress" ||
    activity.kind === "task.completed" ||
    activity.kind === "subagent.metadata"
  ) {
    return true;
  }
  const payload = record(activity.payload);
  return text(payload?.itemType) === "collab_agent_tool_call";
}

/** Fold one timeline activity into the uncapped durable child-agent roster. */
export function projectSubagentActivity(
  current: ReadonlyArray<OrchestrationSubagent>,
  activity: OrchestrationThreadActivity,
): ReadonlyArray<OrchestrationSubagent> {
  if (activity.kind === "task.started" || activity.kind === "task.progress") {
    return reopenResumedAgentRun(linkTaskTranscript(current, activity), activity);
  }
  if (activity.kind === "task.completed") {
    return linkTaskTranscript(settleTaskCompletion(current, activity), activity);
  }
  const metadata = metadataPatch(activity);
  const patches = metadata ? [metadata] : collabPatches(activity);
  if (patches.length === 0) return current;
  const next = [...current];
  for (const patch of patches) {
    // A patch can match more than one row: a spawn that started as a
    // `pending:` placeholder and an id-keyed row learned from a later item
    // are the same agent once a patch carries both keys. All matches merge
    // into one row — the persisted table is unique on id, agentThreadId and
    // spawnCallId per thread, so leaving both rows behind is not a cosmetic
    // duplicate but a constraint violation that fails the write.
    const matches: number[] = [];
    for (let index = 0; index < next.length; index += 1) {
      const entry = next[index];
      if (
        entry &&
        ((patch.agentThreadId !== null && patch.agentThreadId === entry.agentThreadId) ||
          (patch.spawnCallId !== null && patch.spawnCallId === entry.spawnCallId) ||
          patch.id === entry.id)
      ) {
        matches.push(index);
      }
    }
    // A replayed final report is filed under the call the adapter knows the
    // agent by. After a provider restart that is the call that resumed the
    // agent, which owns no row; the task id it carries still names the agent.
    // Only the lifecycle lands there: the synthesized item knows nothing else
    // about the agent. A report naming no known agent stands for itself below,
    // so the agent's only output is kept.
    if (matches.length === 0 && patch.notificationTaskId) {
      const owner = next.findIndex((entry) => entry.transcriptAgentId === patch.notificationTaskId);
      const row = owner >= 0 ? next[owner] : undefined;
      if (row) {
        next[owner] = mergeSubagent(
          row,
          {
            id: row.id,
            ...(patch.status === undefined ? {} : { status: patch.status }),
            // The session reporting the result is the one running the agent.
            // It only fills a gap (an agent recorded before sessions were
            // tracked), never replaces what the row already says.
            sessionProvider: row.sessionProvider ?? patch.sessionProvider ?? null,
            sessionProviderInstanceId:
              row.sessionProviderInstanceId ?? patch.sessionProviderInstanceId ?? null,
            resultBody: patch.resultBody ?? null,
            resultCreatedAt: patch.resultCreatedAt ?? null,
          },
          activity,
        );
        continue;
      }
    }
    // A patch that states no lifecycle status (a background flag, a nesting
    // depth) describes an agent some other activity introduced. When none did
    // — a shell command the harness moved to the background, a resume call
    // for a spawn this process never saw — there is no agent to describe, and
    // a `pending:` row keyed by that call would never receive a stop.
    if (matches.length === 0 && patch.status === undefined) continue;
    const [primary, ...absorbed] = matches;
    let base = primary !== undefined ? next[primary] : undefined;
    for (const index of absorbed) {
      const duplicate = next[index];
      if (base && duplicate) {
        base = mergeSubagent(
          base,
          { ...duplicatePatchFrom(duplicate), id: duplicate.id },
          activity,
        );
      }
    }
    const merged = mergeSubagent(base, patch, activity);
    if (primary !== undefined) next[primary] = merged;
    else next.push(merged);
    for (let cursor = absorbed.length - 1; cursor >= 0; cursor -= 1) {
      const index = absorbed[cursor];
      if (index !== undefined) next.splice(index, 1);
    }
  }
  return next.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** The roster a revert leaves: agents spawned in the turns it removed go with
 *  them, and agents no turn owns stay. */
export function retainSubagentsAfterRevert(
  subagents: ReadonlyArray<OrchestrationSubagent>,
  retainedTurnIds: ReadonlySet<string>,
): ReadonlyArray<OrchestrationSubagent> {
  return subagents.filter(
    (subagent) => subagent.turnId === null || retainedTurnIds.has(subagent.turnId),
  );
}

/**
 * Carries what a roster knew about who runs each agent onto a roster rebuilt
 * from its activities. A rebuild only recovers what the activities say, and
 * the ones recorded before providers were tracked say nothing: without this, a
 * revert would forget the provider a migration filled in for those agents.
 * Only fills gaps; whatever the rebuild did recover stands.
 */
export function keepKnownSubagentProviders(
  rebuilt: ReadonlyArray<OrchestrationSubagent>,
  previous: ReadonlyArray<OrchestrationSubagent>,
): ReadonlyArray<OrchestrationSubagent> {
  return rebuilt.map((row) => {
    // Matched the way patches are: a rebuild that stops before the agent's id
    // was learned leaves a `pending:` row for the same spawn call.
    const known = previous.find(
      (entry) =>
        entry.id === row.id ||
        (row.agentThreadId !== null && row.agentThreadId === entry.agentThreadId) ||
        (row.spawnCallId !== null && row.spawnCallId === entry.spawnCallId),
    );
    if (!known) return row;
    return {
      ...row,
      ...providerFields({
        agentProvider: row.agentProvider ?? known.agentProvider ?? null,
        sessionProvider: row.sessionProvider ?? known.sessionProvider ?? null,
        sessionProviderInstanceId:
          row.sessionProviderInstanceId ?? known.sessionProviderInstanceId ?? null,
      }),
    };
  });
}

/** Reshapes an absorbed duplicate row into a patch so its learned fields fold
 *  into the surviving row through the same merge path patches use. */
function duplicatePatchFrom(duplicate: OrchestrationSubagent): SubagentPatch {
  return {
    id: duplicate.id,
    agentThreadId: duplicate.agentThreadId,
    parentAgentThreadId: duplicate.parentAgentThreadId,
    spawnCallId: duplicate.spawnCallId,
    transcriptAgentId: duplicate.transcriptAgentId,
    turnId: duplicate.turnId,
    agentPath: duplicate.agentPath,
    parentAgentPath: duplicate.parentAgentPath,
    treeDepth: duplicate.treeDepth,
    ...backgroundedField(duplicate.isBackgrounded),
    agentProvider: duplicate.agentProvider ?? null,
    sessionProvider: duplicate.sessionProvider ?? null,
    sessionProviderInstanceId: duplicate.sessionProviderInstanceId ?? null,
    nickname: duplicate.nickname,
    role: duplicate.role,
    objective: duplicate.objective,
    status: duplicate.status,
    requestedModel: duplicate.requestedModel,
    resolvedModel: duplicate.resolvedModel,
    reasoningEffort: duplicate.reasoningEffort,
    modelProvenance: duplicate.modelProvenance,
    reasoningEffortProvenance: duplicate.reasoningEffortProvenance,
    resultBody: duplicate.resultBody,
    resultCreatedAt: duplicate.resultCreatedAt,
    ...(duplicate.resultEventSequence !== undefined
      ? { resultEventSequence: duplicate.resultEventSequence }
      : {}),
    ...(duplicate.liveEventSequence !== undefined
      ? { liveEventSequence: duplicate.liveEventSequence }
      : {}),
  };
}

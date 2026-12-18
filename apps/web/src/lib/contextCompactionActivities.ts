import type {
  OrchestrationThreadActivity,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNormalizedString(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

function activityOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  const leftSequence = typeof left.sequence === "number" ? left.sequence : null;
  const rightSequence = typeof right.sequence === "number" ? right.sequence : null;
  if (leftSequence !== null || rightSequence !== null) {
    if (leftSequence === null) return -1;
    if (rightSequence === null) return 1;
    if (leftSequence !== rightSequence) return leftSequence - rightSequence;
  }
  const created = left.createdAt.localeCompare(right.createdAt);
  return created === 0 ? left.id.localeCompare(right.id) : created;
}

function sameParticipant(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): boolean {
  return (left.participantId ?? null) === (right.participantId ?? null);
}

function contextCompactionPayload(
  activity: OrchestrationThreadActivity,
): Record<string, unknown> | null {
  return activity.kind === "context-compaction" ? asRecord(activity.payload) : null;
}

function isManualSyntheticContextCompactionActivity(
  activity: OrchestrationThreadActivity,
): boolean {
  const payload = contextCompactionPayload(activity);
  if (!payload) {
    return false;
  }
  const detail = asRecord(payload.detail);
  return (
    asNormalizedString(payload.status) === "inprogress" &&
    asNormalizedString(detail?.trigger) === "manual"
  );
}

function isConcreteContextCompactionActivity(activity: OrchestrationThreadActivity): boolean {
  const payload = contextCompactionPayload(activity);
  if (!payload || isManualSyntheticContextCompactionActivity(activity)) {
    return false;
  }
  const status = asNormalizedString(payload.status);
  return (
    asNormalizedString(payload.sourceItemType) === "context_compaction" ||
    status === "completed" ||
    status === "failed"
  );
}

export function filterSupersededManualContextCompactionActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadActivity[] {
  const ordered = [...activities].toSorted(activityOrder);
  const supersededIds = new Set<string>();
  for (let index = 0; index < ordered.length; index += 1) {
    const activity = ordered[index];
    if (!activity || !isManualSyntheticContextCompactionActivity(activity)) {
      continue;
    }
    const hasLaterConcreteCompaction = ordered
      .slice(index + 1)
      .some(
        (candidate) =>
          sameParticipant(activity, candidate) && isConcreteContextCompactionActivity(candidate),
      );
    if (hasLaterConcreteCompaction) {
      supersededIds.add(activity.id);
    }
  }
  return activities.filter((activity) => !supersededIds.has(activity.id));
}

export function hasActiveContextCompactionActivity(
  activities: ReadonlyArray<OrchestrationThreadActivity> | undefined,
  options?: {
    readonly participantId?: ThreadParticipantId | null | undefined;
    readonly sessionStatus?: string | null | undefined;
    readonly activeTurnId?: TurnId | null | undefined;
  },
): boolean {
  if (!activities) {
    return false;
  }
  if (
    options !== undefined &&
    "sessionStatus" in options &&
    options.sessionStatus !== "running" &&
    options.sessionStatus !== "starting"
  ) {
    return false;
  }
  const scoped =
    options !== undefined && options.participantId !== undefined
      ? activities.filter((activity) => (activity.participantId ?? null) === options.participantId)
      : activities;
  const ordered = filterSupersededManualContextCompactionActivities(scoped).toSorted(activityOrder);
  for (let index = 0; index < ordered.length; index += 1) {
    const activity = ordered[index];
    if (!activity) {
      continue;
    }
    const payload = contextCompactionPayload(activity);
    const status = asNormalizedString(payload?.status);
    if (status !== "inprogress" && status !== "running" && status !== "pending") {
      continue;
    }
    // A turn-scoped compaction from an earlier turn that already ended is stale.
    if (
      activity.turnId !== null &&
      options !== undefined &&
      "activeTurnId" in options &&
      activity.turnId !== options.activeTurnId
    ) {
      continue;
    }
    // A turnless compaction superseded by a later turn or completed compaction
    // from the same participant (e.g. after a hard process crash) is stale.
    if (activity.turnId === null) {
      const supersededByLaterWork = ordered.slice(index + 1).some((later) => {
        if (!sameParticipant(activity, later)) {
          return false;
        }
        if (later.turnId !== null) {
          return true;
        }
        const laterPayload = contextCompactionPayload(later);
        const laterStatus = asNormalizedString(laterPayload?.status);
        return laterStatus === "completed" || laterStatus === "failed";
      });
      if (supersededByLaterWork) {
        continue;
      }
    }
    return true;
  }
  return false;
}

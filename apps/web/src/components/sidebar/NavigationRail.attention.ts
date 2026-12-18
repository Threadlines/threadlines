import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import type { Project, SidebarThreadSummary } from "../../types";
import {
  isUnreadResultStatus,
  seenInboxThread,
  resolveThreadAttention,
  type ThreadSeenSources,
} from "../Sidebar.logic";

export function createDestinationAttentionSelector(
  projects: readonly Pick<Project, "id" | "environmentId" | "kind">[],
) {
  const chats = new Set<string>();
  for (const project of projects) {
    if (project.kind === "general-chat") {
      chats.add(scopedProjectKey(scopeProjectRef(project.environmentId, project.id)));
    }
  }
  const empty = {
    threadsNeedYou: 0,
    threadsWorking: 0,
    chatsNeedYou: 0,
    chatsWorking: 0,
    unread: 0,
  };
  let counts = { ...empty };
  type Badge = keyof typeof empty | null;
  const badges = new WeakMap<ReturnType<typeof seenInboxThread>, Badge>();
  function badge(thread: SidebarThreadSummary, sources: ThreadSeenSources): Badge {
    if (thread.archivedAt !== null) return null;
    const entry = seenInboxThread(thread, sources);
    const cached = badges.get(entry);
    if (cached !== undefined) return cached;
    const { lastVisitedAt, status } = entry;
    const attention = resolveThreadAttention(thread, status, lastVisitedAt);
    const chat = chats.has(
      scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
    );
    let result: Badge = null;
    if (attention === "needs-you") result = chat ? "chatsNeedYou" : "threadsNeedYou";
    else if (attention === "working") result = chat ? "chatsWorking" : "threadsWorking";
    else if (chat && isUnreadResultStatus(status)) result = "unread";
    badges.set(entry, result);
    return result;
  }

  let previous: readonly SidebarThreadSummary[] = [];
  let previousSources: ThreadSeenSources | undefined;
  return (
    threads: readonly SidebarThreadSummary[],
    pending: number,
    sources: ThreadSeenSources,
  ) => {
    if (sources !== previousSources) {
      previousSources = sources;
      previous = [];
      counts = { ...empty };
    }
    if (threads !== previous) {
      for (let i = 0; i < Math.max(previous.length, threads.length); i++) {
        const before = previous[i];
        const after = threads[i];
        if (before === after) continue;
        const removed = before ? badge(before, sources) : null;
        const added = after ? badge(after, sources) : null;
        if (removed !== null) counts[removed]--;
        if (added !== null) counts[added]++;
      }
      previous = threads;
    }
    return {
      threadsNeedYou: counts.threadsNeedYou + pending,
      threadsWorking: counts.threadsWorking,
      chatsNeedYou: counts.chatsNeedYou,
      chatsWorking: counts.chatsWorking,
      chatsUnread: counts.unread > 0,
    };
  };
}

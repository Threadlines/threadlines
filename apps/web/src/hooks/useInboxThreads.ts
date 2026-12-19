import { useAllPullRequestRecords } from "../environments/pullRequests/pullRequestRecordsStore";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import type { ScopedProjectRef } from "@threadlines/contracts";
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { useParams } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";

import {
  canMarkThreadDone,
  familyParentKeyOf,
  fileInboxThreads,
  inboxThreadKey,
  isThreadDone,
  type FiledInboxThread,
  freshThreadDoneOverride,
  resolveDoneTimestamp,
  seenInboxThread,
  type ThreadStatusPill,
  wasOpenThreadInLiveFamily,
} from "../components/Sidebar.logic";
import { resolveLinkedThreadRouteRef } from "../environments/links/linkedThreads";
import { resolveThreadRouteRef } from "../threadRoutes";
import { useRemoteFamilyChildren } from "./useRemoteFamilyChildren";
import {
  resolveLinkedThreadPullRequests,
  resolveThreadPullRequest,
  resolveThreadPullRequestsSettledAt,
  threadPullRequestLookupRequests,
  type ThreadPullRequest,
} from "../components/pull-requests/pullRequests.logic";
import {
  PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  useCachedSettledPullRequests,
  usePullRequestLists,
  type PullRequestListSnapshot,
} from "../lib/pullRequestsReactQuery";
import { usePullRequestLookups } from "../lib/pullRequestLookups";
import { derivePhysicalProjectKey, selectProjectGroupingSettings } from "../logicalProject";
import {
  buildPhysicalToLogicalProjectKeyMap,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import {
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../store";
import type { Project, SidebarThreadSummary } from "../types";
import { leadThreadKeysOf } from "../leadChat";
import { useUiStateStore } from "../uiStateStore";
import { useSettings } from "./useSettings";
import { useKept } from "./useStableIdentity";
import { useSharedTimeTick } from "./useSharedTimeTick";
import { useSidebarProjectSnapshots } from "./useSidebarProjectSnapshots";

// The queued-turn grace window is measured in minutes, so a coarse clock is
// enough to keep "can this be marked done" honest without re-rendering often.
// It is shared: the sidebar, the family tabs and the rest file threads at the
// same moment, so a child that leaves its family leaves everywhere at once.
const INBOX_CLOCK_INTERVAL_MS = 30_000;

/** One inbox row's thread, filed and labelled the way the sidebar draws it. */
export interface InboxEntry {
  thread: SidebarThreadSummary;
  threadKey: string;
  status: ThreadStatusPill | null;
  lastVisitedAt: string | undefined;
  projectKey: string;
  projectLabel: string | null;
  isDone: boolean;
  canMarkDone: boolean;
  doneAt: string | null;
  /** See FiledInboxThread.seenAt. */
  seenAt: string | undefined;
  /** When its work last moved; see InboxFamilyExit. */
  settledAt: string | null;
  /** When its answer last reached its parent; see InboxFamilyExit. */
  deliveredAt: string | null;
  /** Wrapped by the user's own word rather than a wrap-up rule. */
  wrappedByUser: boolean;
  /** Its project's lead chat; see `staysOnTop`. */
  isLead: boolean;
}

/** A general chat with its seen-aware status, and when the user last saw it. */
export interface InboxGeneralChatEntry {
  readonly threadKey: string;
  readonly thread: SidebarThreadSummary;
  readonly status: ThreadStatusPill | null;
  readonly lastVisitedAt: string | undefined;
}

export interface InboxThreads {
  readonly projects: Project[];
  readonly sidebarThreads: ReadonlyArray<SidebarThreadSummary>;
  readonly sidebarProjects: SidebarProjectSnapshot[];
  readonly sidebarProjectByKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly resolveProjectKeyForRef: (projectRef: ScopedProjectRef) => string;
  readonly resolveThreadProjectKey: (thread: SidebarThreadSummary) => string;
  readonly generalChatProjectKeys: ReadonlySet<string>;
  /** Open threads outside the general chats: the inbox's rows, Active and Wrapped. */
  readonly inboxThreads: SidebarThreadSummary[];
  readonly openPullRequests: PullRequestListSnapshot;
  /** Each inbox thread's own pull request, from its branch; see `resolveThreadPullRequest`. */
  readonly pullRequestByThreadKey: ReadonlyMap<string, ThreadPullRequest>;
  /** The pull requests each inbox thread's agent opened on other branches, where it has any. */
  readonly linkedPullRequestsByThreadKey: ReadonlyMap<string, readonly ThreadPullRequest[]>;
  readonly nowIso: string;
  /** Scoped keys of every project's lead chat. */
  readonly leadThreadKeys: ReadonlySet<string>;
  readonly entries: InboxEntry[];
  readonly generalChatEntries: InboxGeneralChatEntry[];
  /**
   * The thread open in the chat when its family held it at the moment it was
   * opened, else null: it stays in that family while open, even once it is
   * wrapped or read (`isLiveFamilyMember`). A child opened from the Wrapped
   * shelf is not held, so it stays in Wrapped.
   */
  readonly heldOpenKey: string | null;
}

const InboxThreadsContext = createContext<InboxThreads | null>(null);

function memoizeByIdentity<K extends object, V extends object | string>(derive: (key: K) => V) {
  const cache = new WeakMap<K, V>();
  return (key: K) => {
    let value = cache.get(key);
    if (value === undefined) {
      value = derive(key);
      cache.set(key, value);
    }
    return value;
  };
}

/**
 * Derives the shared inbox once at the app shell so the sidebar, alert sounds,
 * taskbar status sync, family tabs, title menu, command palette, and boards
 * read the same snapshot instead of repeating the O(threads) derivation.
 */
function useDerivedInboxThreads(): InboxThreads {
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const sidebarThreads = useStore(selectSidebarThreadsAcrossEnvironments);
  // One listing for the whole sidebar: the Pull Requests row's count and every
  // thread row's badge read the same answer, so a poll costs one request.
  const openPullRequests = usePullRequestLists({
    state: "open",
    refetchIntervalMs: PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  });
  const settledPullRequestEntries = useCachedSettledPullRequests();
  const seenThreadOverlays = useUiStateStore((store) => store.seenThreadOverlays);
  const threadSeedVisitedAtById = useUiStateStore((store) => store.threadSeedVisitedAtById);
  const doneThreadOverlays = useUiStateStore((store) => store.doneThreadOverlays);
  const threadWrapUpOnPullRequestSettledById = useUiStateStore(
    (store) => store.threadWrapUpOnPullRequestSettledById,
  );
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const wrapUpOnPullRequestSettled = useSettings((s) => s.wrapUpThreadsOnPullRequestSettled);
  const wrapUpChildThreadsOnFinish = useSettings((s) => s.wrapUpChildThreadsOnFinish);
  const wrapUpIdleThreads = useSettings((s) => s.wrapUpIdleThreads);
  const nowMs = useSharedTimeTick(INBOX_CLOCK_INTERVAL_MS);
  const nowIso = useMemo(() => new Date(nowMs).toISOString(), [nowMs]);

  const physicalToLogicalKey = useMemo(
    () =>
      buildPhysicalToLogicalProjectKeyMap({
        projects,
        settings: projectGroupingSettings,
      }),
    [projects, projectGroupingSettings],
  );
  const projectPhysicalKeyByScopedRef = useMemo(
    () =>
      new Map(
        projects.map((project) => [
          scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
          derivePhysicalProjectKey(project),
        ]),
      ),
    [projects],
  );
  const sidebarProjects = useSidebarProjectSnapshots();
  const sidebarProjectByKey = useMemo(
    () => new Map(sidebarProjects.map((project) => [project.projectKey, project] as const)),
    [sidebarProjects],
  );

  const resolveProjectKeyForRef = useCallback(
    (projectRef: ScopedProjectRef) => {
      const scopedRef = scopedProjectKey(projectRef);
      const physicalKey = projectPhysicalKeyByScopedRef.get(scopedRef) ?? scopedRef;
      return physicalToLogicalKey.get(physicalKey) ?? physicalKey;
    },
    [physicalToLogicalKey, projectPhysicalKeyByScopedRef],
  );
  const resolveThreadProjectKey = useMemo(
    () =>
      memoizeByIdentity((thread: SidebarThreadSummary) =>
        resolveProjectKeyForRef(scopeProjectRef(thread.environmentId, thread.projectId)),
      ),
    [resolveProjectKeyForRef],
  );

  // General chats belong to no project and have their own page; they never
  // join the inbox, which is the list of project work.
  const generalChatProjectKeys = useMemo(
    () =>
      new Set(
        sidebarProjects
          .filter((project) => project.kind === "general-chat")
          .map((project) => project.projectKey),
      ),
    [sidebarProjects],
  );
  const leadIds = useMemo(
    () => new Set(projects.map((project) => project.leadThreadId)),
    [projects],
  );
  const { generalChatThreads, inboxThreads, leads } = useMemo(() => {
    const generalChatThreads: SidebarThreadSummary[] = [];
    const inboxThreads: SidebarThreadSummary[] = [];
    const leads: SidebarThreadSummary[] = [];
    for (const thread of sidebarThreads) {
      if (leadIds.has(thread.id)) leads.push(thread);
      if (thread.archivedAt !== null) continue;
      const target = generalChatProjectKeys.has(resolveThreadProjectKey(thread))
        ? generalChatThreads
        : inboxThreads;
      target.push(thread);
    }
    return { generalChatThreads, inboxThreads, leads };
  }, [generalChatProjectKeys, leadIds, resolveThreadProjectKey, sidebarThreads]);

  const leadThreadKeys = useKept(
    useMemo(() => leadThreadKeysOf(projects, leads), [projects, leads]),
    (a, b) => a.size === b.size && [...a].every((key) => b.has(key)),
  );

  // A stream changes the thread's timestamps, but the listings and lookups
  // only depend on its repository, branch and linked pull requests.
  const pullRequestThreads = useKept(
    inboxThreads,
    (a, b) =>
      a.length === b.length &&
      a.every((thread, index) => {
        const next = b[index]!;
        return (
          thread === next ||
          (thread.id === next.id &&
            thread.environmentId === next.environmentId &&
            thread.projectId === next.projectId &&
            thread.branch === next.branch &&
            thread.pinnedAt === next.pinnedAt &&
            (thread.linkedPullRequests === next.linkedPullRequests ||
              ((thread.linkedPullRequests?.length ?? 0) ===
                (next.linkedPullRequests?.length ?? 0) &&
                (thread.linkedPullRequests ?? []).every((pr, index) => {
                  const other = next.linkedPullRequests?.[index];
                  return other?.number === pr.number && other.url === pr.url;
                }))))
        );
      }),
  );

  // What the listings and lookups know about each inbox thread, built once for
  // the whole sidebar: the row badges read it, and so does the rule that files
  // a thread whose branch has landed. Rows still consult their own git status
  // for the branch they are standing on; this is the answer for the ones that
  // moved, and for every Wrapped row. The listings keep only the newest few
  // settled pull requests, so whatever the open one does not carry is looked
  // up on its own.
  const pullRequestLookups = usePullRequestLookups(
    useMemo(
      () =>
        threadPullRequestLookupRequests({
          threads: pullRequestThreads,
          projects,
          openEntries: openPullRequests.entries,
        }),
      [pullRequestThreads, openPullRequests.entries, projects],
    ),
    {
      openEntries: openPullRequests.entries,
      openList: openPullRequests,
      settledEntries: settledPullRequestEntries,
      // Run the filing rules only when choosing a cold batch. A thread
      // already wrapped by another rule can wait for its historical badge.
      wrapCandidates: () => {
        const candidates = fileInboxThreads({
          threads: inboxThreads,
          leadThreadKeys,
          seenSources: { seenThreadOverlays, threadSeedVisitedAtById },
          doneOverlays: doneThreadOverlays,
          now: nowIso,
          wrapUpChildThreadsOnFinish,
          wrapUpIdleThreads,
          pullRequestSettledAt: () => null,
        }).filter(
          ({ thread, threadKey, isDone, lastVisitedAt, override }) =>
            !isDone &&
            !leadThreadKeys.has(threadKey) &&
            (threadWrapUpOnPullRequestSettledById[threadKey] ?? wrapUpOnPullRequestSettled) &&
            isThreadDone(thread, override, {
              now: nowIso,
              lastVisitedAt,
              pullRequestSettledAt: nowIso,
            }),
        );
        return new Set(
          threadPullRequestLookupRequests({
            threads: candidates.map(({ thread }) => thread),
            projects,
            openEntries: openPullRequests.entries,
          }).map((request) => request.key),
        );
      },
    },
  );
  // What each computer last heard about its pull requests, whoever asked: a
  // merge one read saw files its thread away without waiting for these lists.
  const pullRequestRecords = useAllPullRequestRecords();
  const pullRequestByThreadKey = useMemo(() => {
    const byThreadKey = new Map<string, ThreadPullRequest>();
    if (
      openPullRequests.entries.length === 0 &&
      settledPullRequestEntries.length === 0 &&
      pullRequestLookups.size === 0
    ) {
      return byThreadKey;
    }
    for (const thread of pullRequestThreads) {
      const pullRequest = resolveThreadPullRequest({
        thread,
        gitStatus: null,
        openEntries: openPullRequests.entries,
        settledEntries: settledPullRequestEntries,
        lookups: pullRequestLookups,
        projects,
        records: pullRequestRecords(thread.environmentId),
      });
      if (pullRequest) {
        byThreadKey.set(inboxThreadKey(thread), pullRequest);
      }
    }
    return byThreadKey;
  }, [
    pullRequestThreads,
    openPullRequests.entries,
    projects,
    pullRequestLookups,
    pullRequestRecords,
    settledPullRequestEntries,
  ]);
  // The pull requests each thread's agent opened on other branches, from the
  // same reads. A row's tag shows one pull request and counts the rest, and
  // the thread waits for all of them before a landing files it.
  const linkedPullRequestsByThreadKey = useMemo(() => {
    const byThreadKey = new Map<string, readonly ThreadPullRequest[]>();
    for (const thread of pullRequestThreads) {
      if ((thread.linkedPullRequests?.length ?? 0) === 0) {
        continue;
      }
      const threadKey = inboxThreadKey(thread);
      const linked = resolveLinkedThreadPullRequests({
        thread,
        ownNumber: pullRequestByThreadKey.get(threadKey)?.number ?? null,
        projects,
        openEntries: openPullRequests.entries,
        settledEntries: settledPullRequestEntries,
        lookups: pullRequestLookups,
        records: pullRequestRecords(thread.environmentId),
      });
      if (linked.length > 0) {
        byThreadKey.set(threadKey, linked);
      }
    }
    return byThreadKey;
  }, [
    pullRequestThreads,
    openPullRequests.entries,
    projects,
    pullRequestByThreadKey,
    pullRequestLookups,
    pullRequestRecords,
    settledPullRequestEntries,
  ]);

  const toEntry = useMemo(
    () =>
      memoizeByIdentity((filed: FiledInboxThread): InboxEntry => {
        const { thread, threadKey, lastVisitedAt, seenAt, status, override, isDone } = filed;
        const projectKey = resolveThreadProjectKey(thread);
        return {
          thread,
          threadKey,
          status,
          lastVisitedAt,
          projectKey,
          projectLabel: sidebarProjectByKey.get(projectKey)?.displayName ?? null,
          isDone,
          // A pinned row never offers the wrap-up check: the pin says "keep
          // this here", and a hover affordance that files it away contradicts
          // it. Unpinning brings the action back. A lead chat is kept the same way.
          canMarkDone:
            thread.pinnedAt === null &&
            !leadThreadKeys.has(threadKey) &&
            canMarkThreadDone(thread, { lastVisitedAt, now: nowIso }),
          doneAt: isDone ? resolveDoneTimestamp(thread, override) : null,
          seenAt,
          settledAt: resolveDoneTimestamp(thread, null),
          deliveredAt: thread.handedBackAt ?? null,
          wrappedByUser: isDone && freshThreadDoneOverride(thread, override)?.state === "done",
          isLead: leadThreadKeys.has(threadKey),
        };
      }),
    [leadThreadKeys, nowIso, resolveThreadProjectKey, sidebarProjectByKey],
  );

  const settledByKey = useMemo(() => {
    const settled = new Map<string, string>();
    const record = (key: string) => {
      const at = resolveThreadPullRequestsSettledAt({
        own: pullRequestByThreadKey.get(key),
        linked: linkedPullRequestsByThreadKey.get(key) ?? [],
        now: nowIso,
      });
      if (at !== null) settled.set(key, at);
    };
    for (const key of pullRequestByThreadKey.keys()) record(key);
    for (const key of linkedPullRequestsByThreadKey.keys()) {
      if (!pullRequestByThreadKey.has(key)) record(key);
    }
    return settled;
  }, [linkedPullRequestsByThreadKey, nowIso, pullRequestByThreadKey]);

  const entries = useMemo<InboxEntry[]>(
    () =>
      fileInboxThreads({
        leadThreadKeys,
        threads: inboxThreads,
        seenSources: { seenThreadOverlays, threadSeedVisitedAtById },
        doneOverlays: doneThreadOverlays,
        now: nowIso,
        wrapUpChildThreadsOnFinish,
        wrapUpIdleThreads,
        // The thread's own word wins over the app setting. It waits for every
        // pull request the thread has, its own and the ones its agent opened
        // elsewhere. A landing the host did not date is taken as now, which
        // files the thread the way it always did.
        pullRequestSettledAt: (_, threadKey) =>
          (threadWrapUpOnPullRequestSettledById[threadKey] ?? wrapUpOnPullRequestSettled)
            ? (settledByKey.get(threadKey) ?? null)
            : null,
      }).map(toEntry),
    [
      doneThreadOverlays,
      inboxThreads,
      leadThreadKeys,
      nowIso,
      seenThreadOverlays,
      settledByKey,
      toEntry,
      wrapUpChildThreadsOnFinish,
      wrapUpIdleThreads,
      wrapUpOnPullRequestSettled,
      threadSeedVisitedAtById,
      threadWrapUpOnPullRequestSettledById,
    ],
  );

  const generalChatEntries = useMemo(() => {
    const sources = { seenThreadOverlays, threadSeedVisitedAtById };
    return generalChatThreads.map((thread) => seenInboxThread(thread, sources));
  }, [generalChatThreads, seenThreadOverlays, threadSeedVisitedAtById]);

  const heldOpenKey = useHeldOpenKey(entries, nowIso);

  return useMemo(
    () => ({
      projects,
      sidebarThreads,
      sidebarProjects,
      sidebarProjectByKey,
      resolveProjectKeyForRef,
      resolveThreadProjectKey,
      generalChatProjectKeys,
      inboxThreads,
      openPullRequests,
      pullRequestByThreadKey,
      linkedPullRequestsByThreadKey,
      nowIso,
      leadThreadKeys,
      entries,
      generalChatEntries,
      heldOpenKey,
    }),
    [
      entries,
      generalChatEntries,
      heldOpenKey,
      generalChatProjectKeys,
      inboxThreads,
      leadThreadKeys,
      linkedPullRequestsByThreadKey,
      nowIso,
      openPullRequests,
      projects,
      pullRequestByThreadKey,
      resolveProjectKeyForRef,
      resolveThreadProjectKey,
      sidebarProjectByKey,
      sidebarProjects,
      sidebarThreads,
    ],
  );
}

/**
 * The thread open in the chat if its family held it when it was opened
 * (`InboxThreads.heldOpenKey`). Decided once per opening, from the filing at
 * that moment: opening a thread marks it seen, which alone can release a
 * child its family held.
 */
function useHeldOpenKey(entries: readonly InboxEntry[], nowIso: string): string | null {
  const routeThreadKey = useParams({
    strict: false,
    select: (params) => {
      const ref = resolveThreadRouteRef(params);
      return ref === null ? null : scopedThreadKey(ref);
    },
  });
  const linkedRouteKey = useParams({
    strict: false,
    select: (params) => {
      const ref = resolveLinkedThreadRouteRef(params);
      return ref === null ? null : scopedThreadKey(ref);
    },
  });
  const openKey = routeThreadKey ?? linkedRouteKey;
  const remoteFamilyChildren = useRemoteFamilyChildren(nowIso);
  const [hold, setHold] = useState<OpenHold>(NO_OPEN_HOLD);
  if (openKey === null) {
    if (hold !== NO_OPEN_HOLD) setHold(NO_OPEN_HOLD);
    return null;
  }
  const opening = hold.key !== openKey;
  // Held stays held until it closes.
  if (!opening && hold.held === true) return openKey;
  // Its seen stamp from before this visit stamped it, kept from the first
  // render that has it.
  let seenAtWhenOpened = opening ? null : hold.seenAtWhenOpened;
  if (seenAtWhenOpened === null) {
    const open = entries.find((entry) => entry.threadKey === openKey);
    if (open !== undefined) seenAtWhenOpened = { value: open.seenAt };
  }
  // Only a child on a computer this app can't see needs the key set.
  const keys = entries.some((entry) => entry.threadKey === openKey)
    ? null
    : new Set(entries.map((entry) => entry.threadKey));
  const result = wasOpenThreadInLiveFamily({
    openKey,
    entries,
    parentKeyOf: (entry) => familyParentKeyOf(entry.thread),
    remoteChildrenOf: (parent) =>
      keys === null
        ? []
        : remoteFamilyChildren(parent.thread, (threadId) =>
            keys.has(scopedThreadKey(scopeThreadRef(parent.thread.environmentId, threadId))),
          ),
    // Undecided, it is judged as it stood when opened. Not held, it is judged
    // as it stands now: reopened (or sent a new message) it rejoins the family
    // and is held from then on, so wrapping it again doesn't move it away.
    seenAtWhenOpened: !opening && hold.held === false ? undefined : (seenAtWhenOpened ?? undefined),
    now: nowIso,
  });
  const held = !opening && hold.held === false ? result === true : result;
  if (opening || held !== hold.held || seenAtWhenOpened !== hold.seenAtWhenOpened) {
    setHold({ key: openKey, held, seenAtWhenOpened });
  }
  return held === true ? openKey : null;
}

/** Whether the open thread's family holds it (see {@link useHeldOpenKey}). */
interface OpenHold {
  readonly key: string | null;
  /** Null while its family can't be read. */
  readonly held: boolean | null;
  /** Its own seen stamp as it was opened; null until its row was there to read. */
  readonly seenAtWhenOpened: { readonly value: string | undefined } | null;
}

const NO_OPEN_HOLD: OpenHold = { key: null, held: null, seenAtWhenOpened: null };

/** Provides one shared {@link InboxThreads} derivation to all inbox consumers. */
export function InboxThreadsProvider({ children }: { readonly children: ReactNode }) {
  const value = useDerivedInboxThreads();
  return createElement(InboxThreadsContext.Provider, { value }, children);
}

/**
 * The inbox: every open thread with the status its row shows and whether it
 * sits under Active or Wrapped, plus the general chats beside it.
 *
 * The sidebar draws it, and the desktop app counts its unread finished work on
 * the Dock and taskbar. Both read the shared value from {@link InboxThreadsProvider}
 * so the badge can never name a thread the sidebar has filed away.
 */
export function useInboxThreads(): InboxThreads {
  const value = useContext(InboxThreadsContext);
  if (value === null) {
    throw new Error("useInboxThreads must be used within an InboxThreadsProvider.");
  }
  return value;
}

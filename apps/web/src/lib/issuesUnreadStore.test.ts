import type { EnvironmentId, IssueListResult } from "@threadlines/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  __resetIssuesUnreadStoreForTests,
  extractWorkspaceIssueActivity,
  hasUnreadWorkspaceIssueActivity,
  useIssuesUnreadStore,
  workspaceIssueContainerKey,
} from "./issuesUnreadStore";

const ENV_ID = "env-1" as EnvironmentId;

function makeContainer(
  container: string,
  openIssueCount: number | null = 0,
  inWorkspace = true,
): IssueListResult["containers"][number] {
  return {
    provider: "github",
    host: "github.com",
    container,
    account: "badcuban",
    label: container,
    openIssueCount,
    viewerWriteAccess: "allowed",
    repositories: [
      {
        repository: container,
        httpsUrl: `https://github.com/${container}.git`,
        sshUrl: `git@github.com:${container}.git`,
      },
    ],
    inWorkspace,
  };
}

function makeListResult(overrides: Partial<IssueListResult> = {}): IssueListResult {
  return {
    entries: [],
    containers: [makeContainer("Threadlines/threadlines", 0, true)],
    hosts: [
      {
        provider: "github",
        host: "github.com",
        account: "badcuban",
        status: "ready",
        detail: null,
      },
    ],
    nextCursor: null,
    hasMore: false,
    errors: [],
    ...overrides,
  };
}

function makeIssueEntry(
  container: string,
  number: number,
  updatedAt: string,
  inWorkspace = true,
): IssueListResult["entries"][number] {
  return {
    provider: "github",
    host: "github.com",
    container,
    account: "badcuban",
    number,
    title: `Issue #${number}`,
    url: `https://github.com/${container}/issues/${number}`,
    state: "open",
    stateReason: null,
    author: { login: "alice", isBot: false, avatarUrl: null },
    assignees: [],
    labels: [],
    commentCount: 0,
    createdAt: updatedAt,
    updatedAt,
    closedAt: null,
    viewerIsAuthor: false,
    viewerIsAssigned: false,
    viewerWriteAccess: "allowed",
    repositories: [
      {
        repository: container,
        httpsUrl: `https://github.com/${container}.git`,
        sshUrl: `git@github.com:${container}.git`,
      },
    ],
    inWorkspace,
  };
}

beforeEach(() => {
  __resetIssuesUnreadStoreForTests();
});

describe("issuesUnreadStore", () => {
  it("seeds baseline quietly, lights up on new issues, comments, and same-second distinct issues", () => {
    const empty = extractWorkspaceIssueActivity(ENV_ID, makeListResult());
    expect(
      hasUnreadWorkspaceIssueActivity(
        empty.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);

    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(empty.activityByKey, { markAllSeen: false });
    expect(
      hasUnreadWorkspaceIssueActivity(
        empty.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);

    const withNewIssue = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 1255, "2026-12-08T01:00:00Z")],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        withNewIssue.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(true);

    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(withNewIssue.activityByKey, { markAllSeen: true });
    expect(
      hasUnreadWorkspaceIssueActivity(
        withNewIssue.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);

    // A second distinct issue created in the exact same second still triggers unread.
    const sameSecondDistinct = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [
          makeIssueEntry("Threadlines/threadlines", 1256, "2026-12-08T01:00:00Z"),
          makeIssueEntry("Threadlines/threadlines", 1255, "2026-12-08T01:00:00Z"),
        ],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        sameSecondDistinct.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(true);

    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(sameSecondDistinct.activityByKey, { markAllSeen: true });

    // A later comment bumps updatedAt and lights up the dot again.
    const withComment = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 1255, "2026-12-08T01:15:00Z")],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        withComment.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(true);
  });

  it("uses page-1 floor timestamp when hasMore is true so older page-2 issues shifting onto page 1 stay read", () => {
    const page1Full = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        hasMore: true,
        containers: [makeContainer("acme/repo-a", 25, true), makeContainer("acme/repo-b", 3, true)],
        entries: [
          makeIssueEntry("acme/repo-a", 20, "2026-12-08T12:00:00Z"),
          makeIssueEntry("acme/repo-a", 1, "2026-12-08T10:00:00Z"),
        ],
      }),
    );
    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(page1Full.activityByKey, { markAllSeen: false });

    // Repo A closes one issue, letting Repo B's older unchanged issue onto page 1.
    const afterCloseInA = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        hasMore: false,
        containers: [makeContainer("acme/repo-a", 24, true), makeContainer("acme/repo-b", 3, true)],
        entries: [
          makeIssueEntry("acme/repo-a", 20, "2026-12-08T12:00:00Z"),
          makeIssueEntry("acme/repo-b", 5, "2026-12-08T08:00:00Z"),
        ],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        afterCloseInA.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);

    // Genuine new activity on Repo B newer than the floor still triggers unread.
    const newInB = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        hasMore: false,
        containers: [makeContainer("acme/repo-a", 24, true), makeContainer("acme/repo-b", 4, true)],
        entries: [
          makeIssueEntry("acme/repo-b", 6, "2026-12-08T12:30:00Z"),
          makeIssueEntry("acme/repo-a", 20, "2026-12-08T12:00:00Z"),
        ],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        newInB.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(true);
  });

  it("suppresses only the locally mutated issue while still alerting on another issue in the same repo", () => {
    const initial = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 10, "2026-12-07T10:00:00Z")],
      }),
    );
    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(initial.activityByKey, { markAllSeen: false });

    const now = 1_700_000_000_000;
    useIssuesUnreadStore.getState().noteLocalMutation(
      ENV_ID,
      {
        provider: "github",
        host: "github.com",
        container: "Threadlines/threadlines",
        number: 10,
      },
      now,
    );

    // Only issue #10 updated (the user's own comment) -> stays read.
    const afterOwnComment = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 10, "2026-12-07T10:05:00Z")],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        afterOwnComment.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
        useIssuesUnreadStore.getState().pendingLocalMutationIssues,
        now + 2_000,
      ),
    ).toBe(false);

    // Meanwhile someone else opens #11 in the SAME repo -> still triggers unread!
    const concurrentOtherIssue = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [
          makeIssueEntry("Threadlines/threadlines", 11, "2026-12-07T10:05:00Z"),
          makeIssueEntry("Threadlines/threadlines", 10, "2026-12-07T10:05:00Z"),
        ],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        concurrentOtherIssue.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
        useIssuesUnreadStore.getState().pendingLocalMutationIssues,
        now + 2_000,
      ),
    ).toBe(true);

    // Observing absorbs #10 into seenByKey without absorbing #11.
    useIssuesUnreadStore.getState().observeWorkspaceActivity(concurrentOtherIssue.activityByKey, {
      markAllSeen: false,
      nowMs: now + 2_000,
    });
    expect(
      hasUnreadWorkspaceIssueActivity(
        concurrentOtherIssue.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
        useIssuesUnreadStore.getState().pendingLocalMutationIssues,
        now + 3_000,
      ),
    ).toBe(true);
  });

  it("prunes watermarks when a repo is removed from the workspace so re-adding it starts fresh", () => {
    const repoKey = workspaceIssueContainerKey(ENV_ID, {
      provider: "github",
      host: "github.com",
      container: "acme/temp-repo",
    });
    const withTwoRepos = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        containers: [
          makeContainer("Threadlines/threadlines", 0, true),
          makeContainer("acme/temp-repo", 1, true),
        ],
        entries: [makeIssueEntry("acme/temp-repo", 1, "2026-12-01T00:00:00Z")],
      }),
    );
    useIssuesUnreadStore.getState().observeWorkspaceActivity(withTwoRepos.activityByKey, {
      markAllSeen: false,
      authoritativeContainersByEnv: new Map([[ENV_ID, withTwoRepos.authoritativeContainerKeys!]]),
    });
    expect(useIssuesUnreadStore.getState().seenByKey[repoKey]).toBeDefined();

    // Remove acme/temp-repo from the workspace -> clean poll prunes its watermark.
    const withOneRepo = extractWorkspaceIssueActivity(ENV_ID, makeListResult());
    useIssuesUnreadStore.getState().observeWorkspaceActivity(withOneRepo.activityByKey, {
      markAllSeen: false,
      authoritativeContainersByEnv: new Map([[ENV_ID, withOneRepo.authoritativeContainerKeys!]]),
    });
    expect(useIssuesUnreadStore.getState().seenByKey[repoKey]).toBeUndefined();

    // Re-add acme/temp-repo later with newer issues -> seeds fresh without false positive.
    const reAdded = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        containers: [
          makeContainer("Threadlines/threadlines", 0, true),
          makeContainer("acme/temp-repo", 2, true),
        ],
        entries: [makeIssueEntry("acme/temp-repo", 2, "2026-12-08T05:00:00Z")],
      }),
    );
    expect(
      hasUnreadWorkspaceIssueActivity(
        reAdded.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);
  });

  it("ignores non-workspace repos and skips seeding when unauthenticated or errored", () => {
    const unauth = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        hosts: [
          {
            provider: "github",
            host: "github.com",
            account: null,
            status: "unauthenticated",
            detail: "Sign in",
          },
        ],
      }),
    );
    expect(unauth.activityByKey.size).toBe(0);
    expect(unauth.authoritativeContainerKeys).toBeNull();

    const errored = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        errors: [
          {
            provider: "github",
            host: "github.com",
            container: "Threadlines/threadlines",
            reason: "failed",
            detail: "rate limited",
          },
        ],
      }),
    );
    expect(errored.activityByKey.size).toBe(0);
    expect(errored.authoritativeContainerKeys).toBeNull();

    const nonWorkspaceOnly = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        containers: [],
        entries: [makeIssueEntry("other/repo", 9, "2026-12-08T01:00:00Z", false)],
      }),
    );
    expect(nonWorkspaceOnly.activityByKey.size).toBe(0);
  });

  it("waits for initial server hydration before seeding or flagging unread on synced environments", () => {
    const synced = new Set<EnvironmentId>([ENV_ID]);
    const extracted = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 12, "2026-12-08T10:00:00Z")],
      }),
    );

    // Before the server snapshot arrives, observeWorkspaceActivity neither seeds nor queues writes.
    const preHydrationUpdates = useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(extracted.activityByKey, {
        markAllSeen: false,
        syncedEnvironments: synced,
      });
    expect(preHydrationUpdates.size).toBe(0);
    expect(Object.keys(useIssuesUnreadStore.getState().seenByKey)).toHaveLength(0);

    // Hydrate from server with an older baseline -> immediately shows unread.
    useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 2,
      authEpoch: 0,
      watermarks: [
        {
          provider: "github",
          host: "github.com",
          container: "threadlines/threadlines",
          at: "2026-12-08T09:00:00Z",
          numbers: [11],
        },
      ],
    });
    expect(
      hasUnreadWorkspaceIssueActivity(
        extracted.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
        {},
        Date.now(),
        {
          syncedEnvironments: synced,
          serverSyncByEnv: useIssuesUnreadStore.getState().serverSyncByEnv,
        },
      ),
    ).toBe(true);

    // Another device opens Issues and server broadcasts the updated watermark -> dot clears here.
    useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 3,
      authEpoch: 0,
      watermarks: [
        {
          provider: "github",
          host: "github.com",
          container: "threadlines/threadlines",
          at: "2026-12-08T10:00:00Z",
          numbers: [12],
        },
      ],
    });
    expect(
      hasUnreadWorkspaceIssueActivity(
        extracted.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
        {},
        Date.now(),
        {
          syncedEnvironments: synced,
          serverSyncByEnv: useIssuesUnreadStore.getState().serverSyncByEnv,
        },
      ),
    ).toBe(false);
  });

  it("signals authEpochChanged on remote account resets and does not replay legacy storage after a reset", () => {
    // Seed local watermark before server sync attaches.
    const key = workspaceIssueContainerKey(ENV_ID, {
      provider: "github",
      host: "github.com",
      container: "Threadlines/threadlines",
    });
    useIssuesUnreadStore.setState({
      seenByKey: {
        [key]: { at: "2026-12-08T08:00:00Z", numbers: [1] },
      },
    });

    // Server already had an auth reset (authEpoch = 1, version = 1) -> must NOT migrate old local watermark.
    const afterResetConnect = useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 1,
      authEpoch: 1,
      watermarks: [],
    });
    expect(afterResetConnect.legacyUpsertsToMigrate).toEqual([]);
    expect(useIssuesUnreadStore.getState().seenByKey[key]).toBeUndefined();

    // Subsequent authEpoch bump while connected signals authEpochChanged = true.
    const liveReset = useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 2,
      authEpoch: 2,
      watermarks: [],
    });
    expect(liveReset.authEpochChanged).toBe(true);
  });

  it("migrates legacy localStorage watermarks once on a fresh version-0 server store", () => {
    const key = workspaceIssueContainerKey(ENV_ID, {
      provider: "github",
      host: "github.com",
      container: "Threadlines/threadlines",
    });
    useIssuesUnreadStore.setState({
      seenByKey: {
        [key]: { at: "2026-12-08T08:00:00Z", numbers: [5, 6] },
      },
    });

    const result = useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 0,
      authEpoch: 0,
      watermarks: [],
    });
    expect(result.authEpochChanged).toBe(false);
    expect(result.legacyUpsertsToMigrate).toEqual([
      {
        provider: "github",
        host: "github.com",
        container: "threadlines/threadlines",
        at: "2026-12-08T08:00:00Z",
        numbers: [5, 6],
      },
    ]);
  });

  it("keeps 60+ tied-timestamp issues marked seen without relighting the dot", () => {
    const entries = Array.from({ length: 65 }, (_, index) =>
      makeIssueEntry("Threadlines/threadlines", index + 1, "2026-12-08T10:00:00Z"),
    );
    const extracted = extractWorkspaceIssueActivity(ENV_ID, makeListResult({ entries }));
    useIssuesUnreadStore.getState().observeWorkspaceActivity(extracted.activityByKey, {
      markAllSeen: true,
    });
    expect(
      hasUnreadWorkspaceIssueActivity(
        extracted.activityByKey,
        useIssuesUnreadStore.getState().seenByKey,
      ),
    ).toBe(false);
  });

  it("ignores delayed lower-authEpoch snapshots and retries unacknowledged server updates", () => {
    const synced = new Set<EnvironmentId>([ENV_ID]);
    const key = workspaceIssueContainerKey(ENV_ID, {
      provider: "github",
      host: "github.com",
      container: "Threadlines/threadlines",
    });

    // Hydrate at authEpoch 1 with an empty watermark list.
    useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 1,
      authEpoch: 1,
      watermarks: [],
    });

    // A delayed response from authEpoch 0 carrying old account watermarks must be ignored.
    const delayed = useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 9,
      authEpoch: 0,
      watermarks: [
        {
          provider: "github",
          host: "github.com",
          container: "threadlines/threadlines",
          at: "2026-12-08T08:00:00Z",
          numbers: [1],
        },
      ],
    });
    expect(delayed.authEpochChanged).toBe(false);
    expect(useIssuesUnreadStore.getState().seenByKey[key]).toBeUndefined();
    expect(useIssuesUnreadStore.getState().serverSyncByEnv[ENV_ID]?.authEpoch).toBe(1);

    // First observe queues an updateSeen upsert; simulate a transient network failure
    // (no applyServerSnapshot called). A subsequent observe MUST still re-queue it
    // because lastServerSeenByKey has not been acknowledged yet!
    const extracted = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        entries: [makeIssueEntry("Threadlines/threadlines", 15, "2026-12-08T14:00:00Z")],
      }),
    );
    const firstUpdates = useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(extracted.activityByKey, {
        markAllSeen: true,
        syncedEnvironments: synced,
      });
    expect(firstUpdates.get(ENV_ID)?.upserts).toHaveLength(1);

    const retryUpdates = useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(extracted.activityByKey, {
        markAllSeen: true,
        syncedEnvironments: synced,
      });
    expect(retryUpdates.get(ENV_ID)?.upserts).toHaveLength(1);

    // Once the server acknowledges the snapshot, further identical observes send nothing.
    useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 2,
      authEpoch: 1,
      watermarks: [
        {
          provider: "github",
          host: "github.com",
          container: "threadlines/threadlines",
          at: "2026-12-08T14:00:00Z",
          numbers: [15],
        },
      ],
    });
    const afterAck = useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(extracted.activityByKey, {
        markAllSeen: true,
        syncedEnvironments: synced,
      });
    expect(afterAck.size).toBe(0);
  });

  it("preserves Gitea/Forgejo custom-port hosts across unread watermarks and server seen-sync upserts", () => {
    const synced = new Set<EnvironmentId>([ENV_ID]);
    const giteaKey = workspaceIssueContainerKey(ENV_ID, {
      provider: "gitea",
      host: "git.corp.internal:8443",
      container: "team/app",
    });

    // Hydrate from server with an empty initial snapshot for authEpoch 0.
    useIssuesUnreadStore.getState().applyServerSnapshot(ENV_ID, {
      version: 1,
      authEpoch: 0,
      watermarks: [],
    });

    const extracted = extractWorkspaceIssueActivity(
      ENV_ID,
      makeListResult({
        hosts: [
          {
            provider: "gitea",
            host: "git.corp.internal:8443",
            account: "alice",
            status: "ready",
            detail: null,
          },
        ],
        containers: [
          {
            provider: "gitea",
            host: "git.corp.internal:8443",
            container: "team/app",
            label: "team/app",
            openIssueCount: 1,
            viewerWriteAccess: "allowed",
            repositories: [],
            inWorkspace: true,
          },
        ],
        entries: [
          {
            ...makeIssueEntry("team/app", 7, "2026-12-08T15:00:00Z", true),
            provider: "gitea",
            host: "git.corp.internal:8443",
            url: "https://git.corp.internal:8443/team/app/issues/7",
          },
        ],
      }),
    );
    expect(extracted.activityByKey.has(giteaKey)).toBe(true);

    const updates = useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(extracted.activityByKey, {
        markAllSeen: true,
        syncedEnvironments: synced,
      });
    expect(updates.get(ENV_ID)?.upserts).toEqual([
      {
        provider: "gitea",
        host: "git.corp.internal:8443",
        container: "team/app",
        at: "2026-12-08T15:00:00Z",
        numbers: [7],
      },
    ]);
  });
});

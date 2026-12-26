import { ProjectId, ThreadId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  dropLegacyInboxState,
  hydratePersistedProjectState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  readLegacyInboxState,
  readPersistedState,
  reorderProjects,
  resolveDoneOverlay,
  setProjectExpanded,
  settleSeenOverlay,
  syncProjects,
  syncThread,
  syncThreads,
  type UiState,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    pinnedProjectCwds: [],
    seenThreadOverlays: {},
    threadSeedVisitedAtById: {},
    threadChangedFilesExpandedById: {},
    doneThreadOverlays: {},
    threadWrapUpOnPullRequestSettledById: {},
    childThreadFamilyOpenById: {},
    inboxProjectScopeKeys: [],
    inboxEnvironmentScopeId: null,
    collapsedInboxGroups: {},
    inboxWrappedOpen: false,
    inboxGeneralChatsOpen: true,
    sidebarListOpen: true,
    sidebarListFloats: false,
    sidebarFloatingListOpen: false,
    defaultAdvertisedEndpointKey: null,
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("a settled overlay retires once the server value moves off its baseline", () => {
    const threadId = ThreadId.make("thread-1");
    const seen = makeUiState({
      seenThreadOverlays: {
        [threadId]: {
          at: "2026-02-25T12:30:00.700Z",
          baselineAt: null,
          writeId: 1,
          settled: false,
        },
      },
    });

    const confirmed = settleSeenOverlay(seen, threadId, 1, { serverLastSeenAt: null });
    const stillPending = syncThreads(confirmed, [{ key: threadId, serverLastSeenAt: null }]);
    expect(stillPending.seenThreadOverlays[threadId]?.at).toBe("2026-02-25T12:30:00.700Z");

    const retired = syncThreads(confirmed, [
      { key: threadId, serverLastSeenAt: "2026-02-25T12:30:00.700Z" },
    ]);
    expect(retired.seenThreadOverlays).toEqual({});
  });

  it("a seen write the server did not take is kept until the server says something else", () => {
    const threadId = ThreadId.make("thread-1");
    const write = {
      at: "2026-02-25T12:30:00.700Z",
      baselineAt: null,
      writeId: 2,
      settled: false,
    };
    const seen = makeUiState({ seenThreadOverlays: { [threadId]: write } });

    const kept = settleSeenOverlay(seen, threadId, 2, { serverLastSeenAt: null, resendsLeft: 3 });
    expect(kept.seenThreadOverlays[threadId]).toEqual({ ...write, settled: true, resendsLeft: 3 });

    // A late answer to an earlier write that carried the same stamp.
    expect(settleSeenOverlay(seen, threadId, 1, { serverLastSeenAt: null })).toBe(seen);

    // The server's value moved while the attempt was in flight.
    const overtaken = settleSeenOverlay(seen, threadId, 2, {
      serverLastSeenAt: "2026-02-25T12:30:00.699Z",
      resendsLeft: 0,
    });
    expect(overtaken.seenThreadOverlays).toEqual({});
  });

  it("a project on a computer that connects later goes back to its saved place", () => {
    // Saved: remote first. The local computer's projects load first.
    hydratePersistedProjectState({ projectOrderCwds: ["/srv/remote", "/work/local"] });
    const local = { key: "local:/work/local", logicalKey: "local", cwd: "/work/local" };
    const remote = { key: "remote:/srv/remote", logicalKey: "remote", cwd: "/srv/remote" };

    const localOnly = syncProjects(makeUiState(), [local]);
    const both = syncProjects(localOnly, [local, remote]);

    expect(both.projectOrder).toEqual([remote.key, local.key]);
    hydratePersistedProjectState({});
  });

  it("reorderProjects places group before target when dragged from after", () => {
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const initialState = makeUiState({
      projectOrder: [keyB, keyC, keyALocal, keyARemote],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyB]);

    expect(next.projectOrder).toEqual([keyALocal, keyARemote, keyB, keyC]);
  });

  it("reorderProjects with multi-member target inserts after first target occurrence", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyBLocal = "env-local:proj-b";
    const keyBRemote = "env-remote:proj-b";
    const initialState = makeUiState({
      projectOrder: [keyALocal, keyARemote, keyBLocal, keyBRemote],
    });

    const next = reorderProjects(initialState, [keyALocal, keyARemote], [keyBLocal, keyBRemote]);

    // Target members may become non-contiguous; this is fine because the
    // sidebar groups by logical key using first-occurrence positioning.
    expect(next.projectOrder).toEqual([keyBLocal, keyALocal, keyARemote, keyBRemote]);
  });

  it("syncProjects preserves current project order during snapshot recovery", () => {
    const project1 = ProjectId.make("project-1");
    const project2 = ProjectId.make("project-2");
    const project3 = ProjectId.make("project-3");
    const initialState = makeUiState({
      projectExpandedById: {
        [project1]: true,
        [project2]: false,
      },
      projectOrder: [project2, project1],
    });

    const next = syncProjects(initialState, [
      { key: project1, logicalKey: project1, cwd: "/tmp/project-1" },
      { key: project2, logicalKey: project2, cwd: "/tmp/project-2" },
      { key: project3, logicalKey: project3, cwd: "/tmp/project-3" },
    ]);

    expect(next.projectOrder).toEqual([project2, project1, project3]);
    expect(next.projectExpandedById[project2]).toBe(false);
  });

  it("syncProjects keys projectExpandedById by the logical key, not the physical key", () => {
    // In repository grouping mode, multiple physical projects (different
    // environments or different repo-relative paths) collapse into one
    // logical group. The group's expand state must be keyed by the logical
    // key so clicks on the grouped row toggle the shared state, and so the
    // state survives subsequent syncProjects calls (which rebuild the map
    // from incoming inputs).
    const physicalLocal = "env-local:/repo/project";
    const physicalRemote = "env-remote:/repo/project";
    const logicalKey = "repo-canonical-key";

    const initial = syncProjects(makeUiState(), [
      { key: physicalLocal, logicalKey, cwd: "/repo/project" },
      { key: physicalRemote, logicalKey, cwd: "/repo/project" },
    ]);

    expect(initial.projectExpandedById).toEqual({ [logicalKey]: true });

    const afterCollapse = { ...initial, projectExpandedById: { [logicalKey]: false } };
    const next = syncProjects(afterCollapse, [
      { key: physicalLocal, logicalKey, cwd: "/repo/project" },
      { key: physicalRemote, logicalKey, cwd: "/repo/project" },
    ]);

    expect(next.projectExpandedById[logicalKey]).toBe(false);
  });

  it("syncProjects preserves expand state when a project's logical key changes", () => {
    // Example: late-arriving repo metadata flips grouping identity from the
    // physical key to a canonical repository key. The row did not actually
    // change, so the user's collapse choice must carry over.
    const physicalKey = "env-local:/repo/project";
    const previousLogicalKey = physicalKey;
    const nextLogicalKey = "repo-canonical-key";

    const initial = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: previousLogicalKey, cwd: "/repo/project" },
    ]);

    expect(initial.projectExpandedById[previousLogicalKey]).toBe(true);

    const afterCollapse = {
      ...initial,
      projectExpandedById: { [previousLogicalKey]: false },
    };
    const next = syncProjects(afterCollapse, [
      { key: physicalKey, logicalKey: nextLogicalKey, cwd: "/repo/project" },
    ]);

    expect(next.projectExpandedById[nextLogicalKey]).toBe(false);
  });

  it("syncThreads prunes missing thread UI state", () => {
    const thread1 = ThreadId.make("thread-1");
    const thread2 = ThreadId.make("thread-2");
    const initialState = makeUiState({
      threadSeedVisitedAtById: {
        [thread1]: "2026-02-25T12:35:00.000Z",
        [thread2]: "2026-02-25T12:36:00.000Z",
      },
      threadChangedFilesExpandedById: {
        [thread1]: {
          "turn-1": false,
        },
        [thread2]: {
          "turn-2": false,
        },
      },
      threadWrapUpOnPullRequestSettledById: {
        [thread1]: false,
        [thread2]: true,
      },
    });

    const next = syncThreads(initialState, [{ key: thread1 }]);

    expect(next.threadSeedVisitedAtById).toEqual({
      [thread1]: "2026-02-25T12:35:00.000Z",
    });
    expect(next.threadChangedFilesExpandedById).toEqual({
      [thread1]: {
        "turn-1": false,
      },
    });
    expect(next.threadWrapUpOnPullRequestSettledById).toEqual({ [thread1]: false });
  });

  it("keeps a family open on a computer still connecting, and forgets it once it is gone", () => {
    const initialState = makeUiState({
      childThreadFamilyOpenById: {
        "local:parent-kept": true,
        "local:parent-deleted": true,
        "remote:parent": true,
      },
    });

    // The remote computer has not listed its threads yet.
    const next = syncThreads(initialState, [{ key: "local:parent-kept" }], {
      loadedEnvironmentIds: new Set(["local"]),
    });
    expect(next.childThreadFamilyOpenById).toEqual({
      "local:parent-kept": true,
      "remote:parent": true,
    });

    // Once it has, a family it no longer has is forgotten.
    expect(
      syncThreads(next, [{ key: "local:parent-kept" }], {
        loadedEnvironmentIds: new Set(["local", "remote"]),
      }).childThreadFamilyOpenById,
    ).toEqual({ "local:parent-kept": true });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence round-trip", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
    // Reset module-level persistence state so tests don't bleed into each other.
    hydratePersistedProjectState({ collapsedProjectCwds: [], expandedProjectCwds: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the legacy persisted inbox state and drops migrated keys", () => {
    const threadId = ThreadId.make("thread-1");
    const otherThreadId = ThreadId.make("thread-2");
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({
        doneThreadOverrides: {
          [threadId]: { state: "done", at: "2026-02-25T12:30:00.000Z" },
          [otherThreadId]: { state: "active", at: "2026-02-25T12:31:00.000Z" },
        },
        threadLastVisitedAtById: { [threadId]: "2026-02-25T12:32:00.000Z" },
      } satisfies PersistedUiState),
    );

    const legacy = readLegacyInboxState();
    expect(legacy.doneThreadOverrides[threadId]).toEqual({
      state: "done",
      at: "2026-02-25T12:30:00.000Z",
    });
    expect(legacy.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:32:00.000Z");

    dropLegacyInboxState([threadId]);

    const remaining = readLegacyInboxState();
    expect(remaining.doneThreadOverrides).toEqual({
      [otherThreadId]: { state: "active", at: "2026-02-25T12:31:00.000Z" },
    });
    expect(remaining.threadLastVisitedAtById).toEqual({});
  });

  it("carries the inbox machine filter across a restart, and drops a junk value", () => {
    const state = makeUiState({
      inboxProjectScopeKeys: ["github.com/example/repo", "github.com/example/other"],
      inboxEnvironmentScopeId: "env-macbook",
    });
    persistState(state);

    expect(readPersistedState().inboxEnvironmentScopeId).toBe("env-macbook");
    expect(readPersistedState().inboxProjectScopeKeys).toEqual([
      "github.com/example/repo",
      "github.com/example/other",
    ]);

    // A build that could pick only one project saved a single key: it carries
    // over as a scope of one.
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({
        inboxProjectScopeKey: "github.com/example/repo",
      } satisfies PersistedUiState),
    );
    expect(readPersistedState().inboxProjectScopeKeys).toEqual(["github.com/example/repo"]);

    // An empty or non-string value is "no filter", never a scope nothing can
    // match -- that would hide the whole inbox behind a filter with no name.
    window.localStorage.setItem(
      PERSISTED_STATE_KEY,
      JSON.stringify({ inboxEnvironmentScopeId: "" } satisfies PersistedUiState),
    );
    expect(readPersistedState().inboxEnvironmentScopeId).toBe(null);
  });

  it("preserves all-collapsed project state across restart", () => {
    // Regression: pre-fix, persistState only wrote `expandedProjectCwds`, so
    // an empty array on rehydrate was indistinguishable from a fresh install
    // and the syncProjects fallback re-expanded every row.
    const projectA = { key: "kA", logicalKey: "kA", cwd: "/projA" };
    const projectB = { key: "kB", logicalKey: "kB", cwd: "/projB" };

    let state = syncProjects(makeUiState(), [projectA, projectB]);
    state = setProjectExpanded(state, projectA.key, false);
    state = setProjectExpanded(state, projectB.key, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB]);

    expect(rehydrated.projectExpandedById).toEqual({
      [projectA.key]: false,
      [projectB.key]: false,
    });
  });

  it("respects mixed expand state on rehydrate and defaults new projects to expanded", () => {
    const projectA = { key: "kA", logicalKey: "kA", cwd: "/projA" };
    const projectB = { key: "kB", logicalKey: "kB", cwd: "/projB" };
    const projectC = { key: "kC", logicalKey: "kC", cwd: "/projC" };

    let state = syncProjects(makeUiState(), [projectA, projectB]);
    state = setProjectExpanded(state, projectB.key, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB, projectC]);

    expect(rehydrated.projectExpandedById).toEqual({
      [projectA.key]: true,
      [projectB.key]: false,
      [projectC.key]: true,
    });
  });

  it("preserves legacy not-in-expanded-list = collapsed for one upgrade session", () => {
    // Pre-fix shape only stored expandedProjectCwds. Absence of
    // collapsedProjectCwds opts the session into the legacy fallback so
    // upgrade users do not see previously collapsed rows pop open.
    hydratePersistedProjectState({
      expandedProjectCwds: ["/projA"],
    });

    const rehydrated = syncProjects(makeUiState(), [
      { key: "kA", logicalKey: "kA", cwd: "/projA" },
      { key: "kB", logicalKey: "kB", cwd: "/projB" },
    ]);

    expect(rehydrated.projectExpandedById).toEqual({
      kA: true,
      kB: false,
    });
  });

  it("preserves manual project order across restart", () => {
    const projectA = { key: "kOrderA", logicalKey: "kOrderA", cwd: "/order-projA" };
    const projectB = { key: "kOrderB", logicalKey: "kOrderB", cwd: "/order-projB" };
    const projectC = { key: "kOrderC", logicalKey: "kOrderC", cwd: "/order-projC" };

    let state = syncProjects(makeUiState(), [projectA, projectB, projectC]);
    state = reorderProjects(state, [projectC.key], [projectA.key]);
    expect(state.projectOrder).toEqual([projectC.key, projectA.key, projectB.key]);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted.projectOrderCwds).toEqual([projectC.cwd, projectA.cwd, projectB.cwd]);

    hydratePersistedProjectState(persisted);
    // Fresh state (empty projectOrder) so syncProjects derives order from
    // persistedProjectOrderCwds rather than the in-memory projectOrder branch.
    const rehydrated = syncProjects(makeUiState(), [projectA, projectB, projectC]);

    expect(rehydrated.projectOrder).toEqual([projectC.key, projectA.key, projectB.key]);
  });

  it("preserves expand state across restart when project's logical key changes", () => {
    // After restart, in-memory previousExpandedById is empty, so the
    // previousLogicalKey-to-state bridge in syncProjects cannot help. The
    // persisted-cwd fallback is the only mechanism that can carry collapse
    // state across a restart that also flips a project into a new logical
    // group (e.g. late-arriving repo metadata). This locks in that path.
    const physicalKey = "env-local:/lk-restart-proj";
    const previousLogicalKey = physicalKey;
    const cwd = "/lk-restart-proj";

    let state = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: previousLogicalKey, cwd },
    ]);
    state = setProjectExpanded(state, previousLogicalKey, false);
    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    hydratePersistedProjectState(persisted);

    const nextLogicalKey = "lk-restart-canonical";
    const rehydrated = syncProjects(makeUiState(), [
      { key: physicalKey, logicalKey: nextLogicalKey, cwd },
    ]);

    expect(rehydrated.projectExpandedById[nextLogicalKey]).toBe(false);
  });

  it("syncThread updates one thread incrementally and preserves reference identity on no-ops", () => {
    const threadKey = "env-1:thread-1";
    const otherKey = "env-1:thread-2";
    const initial = makeUiState({
      threadSeedVisitedAtById: { [otherKey]: "2026-04-01T00:00:00.000Z" },
      seenThreadOverlays: {
        [threadKey]: {
          at: "2026-04-02T00:00:00.000Z",
          baselineAt: "2026-04-01T00:00:00.000Z",
          settled: true,
          writeId: 1,
        },
        [otherKey]: {
          at: "2026-04-02T00:00:00.000Z",
          baselineAt: "2026-04-01T00:00:00.000Z",
          settled: true,
          writeId: 2,
        },
      },
      doneThreadOverlays: {
        [threadKey]: {
          state: "done",
          at: "2026-04-02T00:00:00.000Z",
          baselineAt: null,
          settled: true,
        },
      },
    });

    const seeded = syncThread(initial, {
      key: threadKey,
      seedVisitedAt: "2026-04-01T00:00:00.000Z",
      serverLastSeenAt: "2026-04-01T00:00:00.000Z",
      serverDoneOverrideAt: null,
    });
    expect(seeded.threadSeedVisitedAtById[threadKey]).toBe("2026-04-01T00:00:00.000Z");
    expect(seeded.seenThreadOverlays).toBe(initial.seenThreadOverlays);
    expect(seeded.doneThreadOverlays).toBe(initial.doneThreadOverlays);

    const noop = syncThread(seeded, {
      key: threadKey,
      seedVisitedAt: "2026-04-03T00:00:00.000Z",
      serverLastSeenAt: "2026-04-01T00:00:00.000Z",
      serverDoneOverrideAt: null,
    });
    expect(noop).toBe(seeded);

    const retired = syncThread(seeded, {
      key: threadKey,
      seedVisitedAt: "2026-04-03T00:00:00.000Z",
      serverLastSeenAt: "2026-04-02T00:00:00.000Z",
      serverDoneOverrideAt: "2026-04-02T00:00:00.000Z",
    });
    expect(retired.seenThreadOverlays[threadKey]).toBeUndefined();
    expect(retired.seenThreadOverlays[otherKey]).toEqual(initial.seenThreadOverlays[otherKey]);
    expect(retired.doneThreadOverlays[threadKey]).toBeUndefined();
    expect(retired.threadSeedVisitedAtById).toBe(seeded.threadSeedVisitedAtById);
  });

  it("resolveDoneOverlay retires immediately when the server already echoed past baseline", () => {
    const threadKey = "env-1:thread-done-race";
    const at = "2026-04-02T00:00:00.000Z";
    const pending = makeUiState({
      doneThreadOverlays: {
        [threadKey]: {
          state: "done",
          at,
          baselineAt: null,
          settled: false,
        },
      },
    });

    const stillPendingServer = resolveDoneOverlay(pending, threadKey, at, "confirmed", null);
    expect(stillPendingServer.doneThreadOverlays[threadKey]).toEqual({
      state: "done",
      at,
      baselineAt: null,
      settled: true,
    });

    const alreadyEchoed = resolveDoneOverlay(pending, threadKey, at, "confirmed", at);
    expect(alreadyEchoed.doneThreadOverlays[threadKey]).toBeUndefined();
  });
});

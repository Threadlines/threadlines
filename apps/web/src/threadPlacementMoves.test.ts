import { scopeThreadRef } from "@threadlines/client-runtime";
import { type EnvironmentApi, EnvironmentId, ProjectId, ThreadId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "./environmentApi";
import { type AppState, useStore } from "./store";
import { moveThreadUnder } from "./threadPlacementMoves";
import type { SidebarThreadSummary } from "./types";

const HERE = EnvironmentId.make("environment-here");
const STUDIO = EnvironmentId.make("environment-studio");
const id = (value: string) => ThreadId.make(value);
const ref = (value: string, environmentId = HERE) => scopeThreadRef(environmentId, id(value));

/** Threads list oldest first, in the order they are given here. */
const thread = (
  value: string,
  minute: number,
  overrides: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary => ({
  id: id(value),
  environmentId: HERE,
  projectId: ProjectId.make("project-1"),
  title: value,
  interactionMode: "default",
  session: null,
  createdAt: `2026-12-01T10:0${minute}:00.000Z`,
  archivedAt: null,
  pinnedAt: null,
  doneOverride: null,
  lastSeenAt: null,
  latestTurn: null,
  branch: null,
  worktreePath: null,
  effectiveCwd: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  cumulativeDiffStat: null,
  ...overrides,
});

const release = thread("release", 0);
const started = { parentThreadId: release.id, attachedToParent: true };
const flake = thread("flake", 1, started);
const onStudio = thread("on-studio", 2, {
  environmentId: STUDIO,
  remoteOrigin: {
    linkDeviceId: "link",
    environmentId: HERE,
    environmentLabel: "Here",
    threadId: release.id,
    threadTitle: "release",
  },
});
const design = thread("design", 3, { placedUnderThreadId: release.id });
const paste = thread("paste", 4);

function setThreads(threads: readonly SidebarThreadSummary[]) {
  const environment = (environmentId: EnvironmentId) => {
    const own = threads.filter((candidate) => candidate.environmentId === environmentId);
    return {
      projectById: {},
      threadIds: own.map((candidate) => candidate.id),
      sidebarThreadSummaryById: Object.fromEntries(
        own.map((candidate) => [candidate.id, candidate]),
      ),
    };
  };
  useStore.setState({
    environmentStateById: { [HERE]: environment(HERE), [STUDIO]: environment(STUDIO) },
  } as unknown as Partial<AppState>);
}

describe("moving a thread in the sidebar", () => {
  const initial = useStore.getState();
  let sent: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    sent = [];
    vi.stubGlobal("window", {});
    for (const environmentId of [HERE, STUDIO]) {
      __setEnvironmentApiOverrideForTests(environmentId, {
        orchestration: {
          dispatchCommand: async (command: object) => {
            sent.push({ ...command, sentTo: environmentId });
            return { sequence: 1 };
          },
        },
      } as unknown as EnvironmentApi);
    }
  });
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    useStore.setState(initial, true);
    vi.unstubAllGlobals();
  });

  it("names every thread under the parent, the ones on other computers too, so each keeps its place", async () => {
    setThreads([release, flake, onStudio, design, paste]);
    await moveThreadUnder({
      threadRef: ref("paste"),
      under: ref("release"),
      beforeId: onStudio.id,
    });
    expect(sent).toEqual([
      expect.objectContaining({
        type: "thread.place",
        threadId: "paste",
        underThreadId: "release",
        childOrder: ["flake", "paste", "on-studio", "design"],
      }),
    ]);

    // One already under it only changes place, on the parent's computer, wherever it runs itself.
    expect(
      await moveThreadUnder({ threadRef: ref("on-studio", STUDIO), under: ref("release") }),
    ).toBeNull();
    expect(sent[1]).toMatchObject({
      type: "thread.child-order.set",
      sentTo: HERE,
      threadId: "release",
      childOrder: ["flake", "design", "on-studio"],
    });
  });

  it("gives a thread back to the one that started it on Undo, unless it has moved again since", async () => {
    setThreads([release, flake, paste]);
    const undo = await moveThreadUnder({ threadRef: ref("flake"), under: ref("paste") });
    const under = (placedUnderThreadId: ThreadId | null) =>
      setThreads([release, { ...flake, attachedToParent: false, placedUnderThreadId }, paste]);

    under(null);
    expect(await undo!()).toBe("This thread moved again.");
    expect(sent).toHaveLength(1);

    under(paste.id);
    await undo!();
    expect(sent[1]).toMatchObject({
      type: "thread.parent-attachment.set",
      threadId: "flake",
      attached: true,
    });
  });
});

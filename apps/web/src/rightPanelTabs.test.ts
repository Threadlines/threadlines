import { describe, expect, it } from "vite-plus/test";

import {
  advanceAgentsAutoOpenEdge,
  type AgentsAutoOpenEdge,
  availableRightPanelTabs,
  closeRightPanelTabState,
  focusRightPanelTabState,
  reconcileRightPanelTabsState,
  retargetRightPanelDiffState,
  type RightPanelTab,
  type RightPanelTabsState,
} from "./rightPanelTabs";

const ALL_TABS = availableRightPanelTabs({ isGeneralChat: false, isDraft: false });

function reconcileFresh(
  input: Partial<Parameters<typeof reconcileRightPanelTabsState>[1]> = {},
): RightPanelTabsState {
  return reconcileRightPanelTabsState(undefined, {
    urlActiveTab: null,
    urlClosed: false,
    urlDiffTarget: {},
    availableTabs: ALL_TABS,
    defaultVisible: false,
    ...input,
  });
}

/** A thread whose sidebar the URL has already settled on `tab`, which is the
 *  state every mutation actually starts from in the app. */
function openedOn(tab: RightPanelTab): RightPanelTabsState {
  return reconcileFresh({ urlActiveTab: tab });
}

describe("reconcileRightPanelTabsState", () => {
  it("adopts a tab the URL was navigated to from outside the strip", () => {
    const opened = openedOn("sourceControl");
    const state = reconcileRightPanelTabsState(opened, {
      urlActiveTab: "diff",
      urlClosed: false,
      urlDiffTarget: { diffFilePath: "src/app.ts" },
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.openTabs).toEqual(["sourceControl", "diff"]);
    expect(state.activeTab).toBe("diff");
    expect(state.diffTarget).toEqual({ diffFilePath: "src/app.ts" });
  });

  it("stays dismissed once the closed URL from closing the last tab arrives", () => {
    const emptied = closeRightPanelTabState(openedOn("agents"), "agents");
    expect(emptied.visible).toBe(false);

    const state = reconcileRightPanelTabsState(emptied, {
      urlActiveTab: null,
      urlClosed: true,
      urlDiffTarget: {},
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.visible).toBe(false);
    expect(state.openTabs).toEqual([]);
  });

  /** A mutation lands a render before its navigation does, so the reconcile has
   *  to sit on its hands until the URL actually moves. */
  it("does not undo a mutation from the URL it has not caught up to yet", () => {
    const closed = closeRightPanelTabState(
      focusRightPanelTabState(openedOn("sourceControl"), "agents"),
      "sourceControl",
    );
    expect(closed.activeTab).toBe("agents");

    const state = reconcileRightPanelTabsState(closed, {
      // The URL still says Changes: the navigation to Agents is in flight.
      urlActiveTab: "sourceControl",
      urlClosed: false,
      urlDiffTarget: {},
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.openTabs).toEqual(["agents"]);
    expect(state.activeTab).toBe("agents");
  });

  it("hides the sidebar when something else closes it", () => {
    const opened = openedOn("agents");
    const state = reconcileRightPanelTabsState(opened, {
      urlActiveTab: null,
      urlClosed: true,
      urlDiffTarget: {},
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.visible).toBe(false);
    // The strip is remembered, so showing the sidebar again restores it.
    expect(state.openTabs).toEqual(["agents"]);
  });

  it("follows the diff panel's own retargeting while the diff tab is active", () => {
    const opened = retargetRightPanelDiffState(openedOn("diff"), { diffMode: "workingTree" });
    const state = reconcileRightPanelTabsState(opened, {
      urlActiveTab: "diff",
      urlClosed: false,
      urlDiffTarget: { diffMode: "workingTree", diffFilePath: "src/app.ts" },
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.diffTarget).toEqual({ diffMode: "workingTree", diffFilePath: "src/app.ts" });
  });

  it("leaves the strip alone when a navigation merely drops the panel params", () => {
    const opened = openedOn("sourceControl");
    const state = reconcileRightPanelTabsState(opened, {
      urlActiveTab: null,
      urlClosed: false,
      urlDiffTarget: {},
      availableTabs: ALL_TABS,
      defaultVisible: false,
    });

    expect(state.visible).toBe(true);
    expect(state.activeTab).toBe("sourceControl");
  });
});

describe("advanceAgentsAutoOpenEdge", () => {
  const freshEdge = (): AgentsAutoOpenEdge => ({ threadKey: null, sawIdle: false });
  const step = (
    edge: AgentsAutoOpenEdge,
    agentsKnown: boolean,
    agentsRunning: boolean,
    threadKey = "thread-1",
  ) => advanceAgentsAutoOpenEdge(edge, { threadKey, agentsKnown, agentsRunning });

  it("triggers on a spawn observed after real idleness", () => {
    const edge = freshEdge();
    expect(step(edge, true, false)).toBe(false);
    expect(step(edge, true, true)).toBe(true);
  });

  it("consumes the edge: one batch triggers once", () => {
    const edge = freshEdge();
    step(edge, true, false);
    expect(step(edge, true, true)).toBe(true);
    expect(step(edge, true, true)).toBe(false);
    // A second spawn while the first batch still runs is the same story.
    expect(step(edge, true, true)).toBe(false);
    // Settling and spawning again is a new batch.
    step(edge, true, false);
    expect(step(edge, true, true)).toBe(true);
  });

  it("never reads a pre-hydration empty publish as idleness", () => {
    // The sequence a reload of a thread with a live agent produces: the chat
    // column publishes empty agent state before the detail snapshot arrives,
    // then the loaded state reports the agent running.
    const edge = freshEdge();
    expect(step(edge, false, false)).toBe(false);
    expect(step(edge, true, true)).toBe(false);
  });

  it("does not treat landing on a thread with running agents as a spawn", () => {
    const edge = freshEdge();
    step(edge, true, false, "thread-1");
    expect(step(edge, true, true, "thread-2")).toBe(false);
  });

  it("re-arms per thread after a switch", () => {
    const edge = freshEdge();
    step(edge, true, false, "thread-1");
    step(edge, true, false, "thread-2");
    expect(step(edge, true, true, "thread-2")).toBe(true);
  });
});

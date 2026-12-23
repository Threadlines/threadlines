import type {
  CiAlertsSnapshot,
  CiAlertsUpdateInput,
  CiFailure,
  EnvironmentId,
  ProjectId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ciFailureName, ciRunPath, createCiAlerts } from "./ciAlerts.logic";
import type { CiAlertsView } from "./ciAlertsStore";

const DESK = "desk" as EnvironmentId;
const LAPTOP = "laptop" as EnvironmentId;
const NOW = Date.parse("2026-12-23T12:00:00.000Z");

function failure(id: string, overrides: Partial<CiFailure> = {}): CiFailure {
  return {
    id,
    projectId: "project" as ProjectId,
    host: "github.com",
    repository: "Threadlines/threadlines",
    runId: "42",
    workflowName: "Desktop Release",
    title: "Desktop Release nightly",
    kind: "main",
    branch: "main",
    job: "Build",
    url: "https://github.com/Threadlines/threadlines/actions/runs/42",
    failedAt: "2026-12-23T11:55:00.000Z",
    announce: true,
    seen: false,
    ...overrides,
  };
}

function snapshot(
  failures: ReadonlyArray<CiFailure>,
  watch?: { enabled: boolean; changedAt: string | null; repository?: string },
): CiAlertsSnapshot {
  return {
    failures,
    repositories: watch
      ? [{ host: "github.com", repository: "Threadlines/threadlines", ...watch }]
      : [],
  };
}

function setup() {
  const sent: Array<{ to: EnvironmentId; input: CiAlertsUpdateInput }> = [];
  const announced: string[] = [];
  const withdrawn: string[] = [];
  const state = {
    view: { failures: [], repositories: [] } as CiAlertsView,
    watching: null as string | null,
    refuse: new Set<EnvironmentId>(),
  };
  const alerts = createCiAlerts({
    send: async (to, input) => {
      sent.push({ to, input });
      if (state.refuse.has(to)) throw new Error("offline");
    },
    publish: (view) => {
      state.view = view;
    },
    announce: ({ id }) => announced.push(id),
    withdraw: (id) => withdrawn.push(id),
    isWatching: ({ id }) => id === state.watching,
    now: () => NOW,
  });
  return { alerts, sent, announced, withdrawn, state };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("announcing", () => {
  it("announces a new failure once across computers, not on first load or after a reconnect", () => {
    const { alerts, announced, state } = setup();
    alerts.receive(DESK, snapshot([failure("old")]));
    alerts.receive(LAPTOP, snapshot([]));
    expect(announced).toEqual([]);

    alerts.receive(DESK, snapshot([failure("new"), failure("old")]));
    alerts.receive(LAPTOP, snapshot([failure("new")]));
    alerts.disconnected(DESK);
    alerts.receive(DESK, snapshot([failure("new"), failure("old")]));

    expect(announced).toEqual(["new"]);
    expect(state.view.failures.map(({ id }) => id).toSorted()).toEqual(["new", "old"]);
  });

  it("stays quiet about old, seen, unannounced and switched-off failures", () => {
    const { alerts, announced } = setup();
    const off = { enabled: false, changedAt: "2026-12-23T11:00:00.000Z" };
    alerts.receive(DESK, snapshot([], off));
    alerts.receive(
      DESK,
      snapshot(
        [
          failure("hours-ago", { repository: "o/other", failedAt: "2026-12-23T11:00:00.000Z" }),
          failure("seen", { repository: "o/other", seen: true }),
          failure("listed-only", { repository: "o/other", announce: false }),
          failure("switched-off", { repository: "THREADLINES/threadlines" }),
        ],
        off,
      ),
    );
    expect(announced).toEqual([]);
  });

  it("marks a failure seen instead when its run is open", () => {
    const { alerts, announced, sent, state } = setup();
    alerts.receive(DESK, snapshot([]));
    state.watching = "new";
    alerts.receive(DESK, snapshot([failure("new")]));
    expect(announced).toEqual([]);
    expect(state.view.failures[0]?.seen).toBe(true);
    expect(sent).toEqual([{ to: DESK, input: { seen: ["new"] } }]);
  });

  it("takes the notice back once the failure is seen on another computer or fixed", () => {
    const { alerts, withdrawn } = setup();
    alerts.receive(DESK, snapshot([]));
    alerts.receive(LAPTOP, snapshot([]));
    alerts.receive(DESK, snapshot([failure("a"), failure("b")]));
    alerts.receive(LAPTOP, snapshot([failure("a", { seen: true })]));
    expect(withdrawn).toEqual(["a"]);
    alerts.receive(DESK, snapshot([failure("a")]));
    expect(withdrawn).toEqual(["a", "b"]);
  });

  it("believes a connected computer over one that left before the fix", () => {
    const { alerts, state } = setup();
    const watch = { enabled: true, changedAt: null };
    const ids = () => state.view.failures.map(({ id }) => id);
    alerts.receive(DESK, snapshot([failure("a")], watch));
    alerts.disconnected(DESK);
    expect(ids()).toEqual(["a"]);
    alerts.receive(LAPTOP, snapshot([failure("a")], watch));
    alerts.receive(LAPTOP, snapshot([], watch));
    expect(ids()).toEqual([]);
  });
});

describe("passing on what a computer missed", () => {
  it("tells each computer once, and one that comes back later", () => {
    const { alerts, sent, state } = setup();
    alerts.receive(DESK, snapshot([failure("a")]));
    alerts.markSeen(["a"]);
    alerts.receive(DESK, snapshot([failure("a", { seen: true })]));
    expect(sent).toEqual([{ to: DESK, input: { seen: ["a"] } }]);

    alerts.receive(LAPTOP, snapshot([failure("a")]));
    alerts.receive(LAPTOP, snapshot([failure("a")]));
    expect(sent.slice(1)).toEqual([{ to: LAPTOP, input: { seen: ["a"] } }]);
    expect(state.view.failures).toMatchObject([{ id: "a", seen: true }]);
  });

  it("sends the newest switch choice to computers with an older one, whatever the spelling", () => {
    const { alerts, sent, state } = setup();
    alerts.receive(DESK, snapshot([], { enabled: false, changedAt: "2026-12-23T10:00:00.000Z" }));
    alerts.receive(
      LAPTOP,
      snapshot([], { enabled: true, changedAt: null, repository: "threadlines/Threadlines" }),
    );
    expect(sent).toEqual([
      {
        to: LAPTOP,
        input: {
          watch: {
            host: "github.com",
            repository: "threadlines/Threadlines",
            enabled: false,
            changedAt: "2026-12-23T10:00:00.000Z",
          },
        },
      },
    ]);
    expect(state.view.repositories).toEqual([
      { host: "github.com", repository: "Threadlines/threadlines", enabled: false },
    ]);
  });

  it("settles when two clients do it at once", async () => {
    // Two computers that disagree, and two clients connected to both.
    const servers = new Map([
      [DESK, snapshot([failure("a", { seen: true })], { enabled: true, changedAt: null })],
      [LAPTOP, snapshot([failure("a")], { enabled: false, changedAt: "2026-12-23T10:00:00.000Z" })],
    ]);
    const clients: Array<ReturnType<typeof createCiAlerts>> = [];
    let sends = 0;
    const report = (id: EnvironmentId) => {
      for (const client of clients) client.receive(id, servers.get(id)!);
    };
    const send = async (id: EnvironmentId, input: CiAlertsUpdateInput) => {
      sends += 1;
      await flush();
      const now = servers.get(id)!;
      servers.set(id, {
        failures: now.failures.map((entry) =>
          input.seen?.includes(entry.id) ? { ...entry, seen: true } : entry,
        ),
        repositories: input.watch ? [input.watch] : now.repositories,
      });
      report(id);
    };
    for (let index = 0; index < 2; index += 1) {
      clients.push(
        createCiAlerts({
          send,
          publish: () => undefined,
          announce: () => undefined,
          withdraw: () => undefined,
          isWatching: () => false,
          now: () => NOW,
        }),
      );
    }
    report(DESK);
    report(LAPTOP);
    for (let turn = 0; turn < 10; turn += 1) await flush();
    expect(sends).toBe(4);
    expect(servers.get(DESK)).toEqual(servers.get(LAPTOP));
  });

  it("tries again after a failed send, once the computer reports", async () => {
    const { alerts, sent, state } = setup();
    state.refuse.add(DESK);
    alerts.receive(DESK, snapshot([failure("a")]));
    alerts.markSeen(["a"]);
    await flush();
    expect(sent).toHaveLength(1);
    state.refuse.clear();
    alerts.receive(DESK, snapshot([failure("a")]));
    expect(sent).toHaveLength(2);
  });
});

describe("switching a repository's alerts", () => {
  const input = { host: "github.com", repository: "threadlines/threadlines", enabled: false };

  it("goes to every computer with it, newer than a choice from a clock that runs ahead", async () => {
    const { alerts, sent, state } = setup();
    alerts.receive(DESK, snapshot([], { enabled: true, changedAt: "2026-12-23T13:00:00.000Z" }));
    alerts.receive(LAPTOP, snapshot([], { enabled: true, changedAt: "2026-12-23T13:00:00.000Z" }));
    await alerts.setEnabled(input);
    expect(state.view.repositories[0]?.enabled).toBe(false);
    expect(sent.map(({ to }) => to)).toEqual([DESK, LAPTOP]);
    expect(sent[0]?.input.watch?.changedAt).toBe("2026-12-23T13:00:00.001Z");
  });

  it("flips back and says so when no computer took it", async () => {
    const { alerts, state } = setup();
    alerts.receive(DESK, snapshot([], { enabled: true, changedAt: null }));
    state.refuse.add(DESK);
    await expect(alerts.setEnabled(input)).rejects.toThrow("offline");
    expect(state.view.repositories[0]?.enabled).toBe(true);
    alerts.disconnected(DESK);
    await expect(alerts.setEnabled(input)).rejects.toThrow("No connected computer");
  });
});

it("names a run by its title only when that starts with the workflow's name", () => {
  expect(ciFailureName(failure("a"))).toBe("Desktop Release nightly");
  expect(ciFailureName(failure("a", { title: "fix(web): stop the flicker (#12)" }))).toBe(
    "Desktop Release",
  );
});

it("addresses a run on a host with a port", () => {
  expect(ciRunPath(failure("a", { host: "git.example.com:8443" }))).toBe(
    "/ci/git.example.com%3A8443/Threadlines/threadlines/42",
  );
});

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderEnablementPatch,
  deriveMaintainedProviderRows,
  groupProviderRows,
  type HeldProviderRows,
  holdProviderRow,
  pruneHeldProviderRows,
} from "../settings/providerEnablement";
import {
  agentsToStartWith,
  chooseStartAgent,
  deriveSetupAgents,
  listStartProjects,
} from "./agentSetup.logic";

const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CURSOR = ProviderDriverKind.make("cursor");
const OPENCODE = ProviderDriverKind.make("opencode");

type SnapshotState = "ready" | "signedOut" | "missing" | "pending" | "offFound" | "offMissing";

function snapshot(driver: ProviderDriverKind, state: SnapshotState): ServerProvider {
  const enabled = state !== "offFound" && state !== "offMissing";
  return {
    driver,
    instanceId: ProviderInstanceId.make(driver),
    enabled,
    installed: state === "ready" || state === "signedOut",
    version: null,
    status: enabled ? (state === "ready" ? "ready" : "warning") : "disabled",
    ...(state === "pending" ? { statusReason: "provider_probe_pending" as const } : {}),
    auth:
      state === "ready"
        ? { status: "authenticated" }
        : state === "signedOut"
          ? { status: "unauthenticated" }
          : { status: "unknown" },
    checkedAt: "2026-10-04T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [],
    ...(state === "offFound" ? { detection: { status: "found" as const, path: "/bin/x" } } : {}),
    ...(state === "offMissing" ? { detection: { status: "notFound" as const } } : {}),
  };
}

// Built-in defaults: Codex and Claude on, the four newer agents off.
const SETTINGS = DEFAULT_UNIFIED_SETTINGS as ServerSettings;

function agentsFor(states: Partial<Record<ProviderDriverKind, SnapshotState>>) {
  const rows = deriveMaintainedProviderRows(SETTINGS);
  const providers = Object.entries(states).map(([driver, state]) =>
    snapshot(ProviderDriverKind.make(driver), state!),
  );
  return deriveSetupAgents({ rows, providers });
}

describe("agent setup", () => {
  const kinds = (agents: ReturnType<typeof agentsFor>) => agents.map((agent) => agent.driverKind);

  it("lists what is on this computer and the free agent, or the three to install first", () => {
    const some = agentsFor({ [CODEX]: "pending", [CLAUDE]: "signedOut", [CURSOR]: "offFound" });
    // Codex may turn up yet. Until it does, nobody knows whether it is here.
    expect(kinds(agentsToStartWith(some))).toEqual([CLAUDE, CURSOR, OPENCODE]);

    const none = agentsFor({ [CODEX]: "missing", [CLAUDE]: "missing", [OPENCODE]: "offMissing" });
    expect(kinds(agentsToStartWith(none))).toEqual([OPENCODE, CLAUDE, CODEX]);
  });

  it("sends the first message to a ready agent with nothing left to ask", () => {
    const entry = (driver: ProviderDriverKind, unanswered = false) => ({
      instanceId: ProviderInstanceId.make(driver),
      snapshot: {
        ...snapshot(driver, "ready"),
        ...(unanswered ? { dataSharing: { enabled: true, acknowledged: false } } : {}),
      },
    });
    const muse = entry(ProviderDriverKind.make("muse"), true);
    const claude = entry(CLAUDE);
    const codex = entry(CODEX);
    const choose = (
      ready: ReadonlyArray<typeof codex>,
      guesses: ReadonlyArray<string>,
      picked: string | null = null,
    ) =>
      chooseStartAgent({
        ready,
        guesses: guesses.map((id) => ProviderInstanceId.make(id)),
        picked: picked === null ? null : ProviderInstanceId.make(picked),
      })?.instanceId;

    // The default is signed out, so the next guess that is ready takes it.
    expect(choose([claude, codex], ["opencode", "codex", "claudeAgent"])).toBe("codex");
    expect(choose([muse, claude], ["muse"])).toBe("claudeAgent");
    // Picked by hand, or the only one there is: the page asks its question.
    expect(choose([muse, claude], [], "muse")).toBe("muse");
    expect(choose([muse], [])).toBe("muse");
    expect(choose([], ["codex"])).toBeUndefined();
  });

  it("turns agents on and off in one write that keeps custom instances", () => {
    const settings = {
      ...SETTINGS,
      providerInstances: {
        ...SETTINGS.providerInstances,
        [ProviderInstanceId.make("codex_work")]: { driver: CODEX, enabled: true },
      },
    } as ServerSettings;
    const row = (driver: ProviderDriverKind) =>
      deriveMaintainedProviderRows(settings).find((candidate) => candidate.driver === driver)!;

    const patch = buildProviderEnablementPatch({
      settings,
      changes: [
        { row: row(CODEX), enabled: false },
        { row: row(CLAUDE), enabled: true },
        { row: row(CURSOR), enabled: true },
      ],
    });

    const instances = patch.providerInstances ?? {};
    expect(instances[ProviderInstanceId.make("codex")]?.enabled).toBe(false);
    expect(instances[ProviderInstanceId.make("claudeAgent")]?.enabled ?? true).toBe(true);
    expect(instances[ProviderInstanceId.make("cursor")]?.enabled).toBe(true);
    expect(instances[ProviderInstanceId.make("codex_work")]).toEqual({
      driver: CODEX,
      enabled: true,
    });
  });
});

describe("listStartProjects", () => {
  const project = (cwd: string, name = cwd.split("/").at(-1)!) => ({ cwd, name });
  const folder = (path: string, agent: "claudeAgent" | "codex" = "codex") => ({
    path,
    agent,
    lastUsedAt: "2026-10-04T00:00:00.000Z",
  });

  it("puts each folder once, with a picked one and the launch folder first", () => {
    const shop = project("/code/shop", "Shop");
    const site = project("/code/site");
    const listed = listStartProjects({
      pickedPaths: ["/code/notes/"],
      launchPath: "/code/site",
      projects: [shop, site],
      folders: [folder("/code/shop", "claudeAgent"), folder("/code/notes"), folder("/code/api")],
      chosenKey: null,
    });
    expect(listed.map(({ name, from, project }) => [name, from, project])).toEqual([
      ["notes", "picked", null],
      ["site", "launch_folder", site],
      ["Shop", "threadlines", shop],
      ["api", "agent_history", null],
    ]);
    expect(listed.map(({ history }) => history?.agent)).toEqual([
      "codex",
      undefined,
      "claudeAgent",
      "codex",
    ]);
  });

  it("leaves out the launch folder when it is no project", () => {
    // The desktop app starts its server in the home folder.
    const listed = listStartProjects({
      pickedPaths: [],
      launchPath: "/Users/me",
      projects: [],
      folders: [folder("/code/api")],
      chosenKey: null,
    });
    expect(listed.map(({ path }) => path)).toEqual(["/code/api"]);
  });

  it("keeps the chosen project when busier ones push it down", () => {
    const listed = listStartProjects({
      pickedPaths: [],
      launchPath: null,
      projects: ["/code/a", "/code/b", "/code/c", "/code/d", "/code/chosen"].map((cwd) =>
        project(cwd),
      ),
      folders: [],
      chosenKey: "/code/chosen",
    });
    expect(listed.map(({ name }) => name)).toEqual(["a", "b", "c", "chosen"]);
  });
});

describe("Providers page groups", () => {
  const rows = deriveMaintainedProviderRows(SETTINGS);
  const rowFor = (driver: ProviderDriverKind) => rows.find((row) => row.driver === driver)!;
  const drivers = (group: ReadonlyArray<{ readonly driver: ProviderDriverKind }>) =>
    group.map((row) => row.driver);
  const NONE: HeldProviderRows = new Map();

  it("keeps a switched row in its group until it is let go", () => {
    // Codex is on by default. Switching it off holds it under "In use".
    const held = holdProviderRow(NONE, rowFor(CODEX), false);
    const switchedOff = rows.map((row) =>
      row.driver === CODEX ? { ...row, instance: { ...row.instance, enabled: false } } : row,
    );

    expect(drivers(groupProviderRows(switchedOff, held).inUse)).toContain(CODEX);
    // Let go (the pointer left the list): it settles under "Not in use".
    expect(drivers(groupProviderRows(switchedOff, NONE).notInUse)).toContain(CODEX);
  });

  it("lets go of a row that is switched straight back", () => {
    const held = holdProviderRow(NONE, rowFor(CODEX), false);
    const switchedOff = {
      ...rowFor(CODEX),
      instance: { ...rowFor(CODEX).instance, enabled: false },
    };

    expect(holdProviderRow(held, switchedOff, true).size).toBe(0);
  });

  it("drops a hold once the row is back where it was held, or gone", () => {
    const held = holdProviderRow(NONE, rowFor(CODEX), false);
    const switchedOff = rows.map((row) =>
      row.driver === CODEX ? { ...row, instance: { ...row.instance, enabled: false } } : row,
    );

    // Still switched off: the hold stands (and the map is not rebuilt).
    expect(pruneHeldProviderRows(held, switchedOff)).toBe(held);
    // The write failed and Codex is on again, where it was held: nothing to hold.
    expect(pruneHeldProviderRows(held, rows).size).toBe(0);
    // The row was deleted elsewhere.
    expect(
      pruneHeldProviderRows(
        held,
        switchedOff.filter((row) => row.driver !== CODEX),
      ).size,
    ).toBe(0);
  });
});

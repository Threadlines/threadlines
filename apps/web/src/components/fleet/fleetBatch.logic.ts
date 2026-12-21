import { hasPendingIdleUpdate } from "@threadlines/contracts";
import type {
  EnvironmentId,
  FleetUpdateRequest,
  FleetUpdateStatus,
  ServerConfig,
} from "@threadlines/contracts";
import { compareSemverVersions, parseSemver } from "@threadlines/shared/semver";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";

import {
  formatProviderList,
  type ProviderUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { confirmedAgentUpdate, fleetAgents } from "./fleetSoftware.logic";
import { FLEET_RECONNECT_WAIT_MS, type PendingRestart } from "./fleetRestart";

export interface BatchComputer {
  id: EnvironmentId;
  label: string;
}

interface Software {
  key: string;
  name: string;
  version: string;
  current: string | null;
}

export type BatchItem = Software &
  (
    | { kind: "app"; channel: "latest" | "nightly"; offerId: string; staged: boolean }
    | { kind: "agent"; candidate: ProviderUpdateCandidate }
  );

export interface BatchTarget extends BatchComputer {
  reviewId: string;
  items: BatchItem[];
  notes: string[];
  /** Soft active work on a busy computer that the user can opt into force-updating. */
  activeWork?: string[];
  /** Whether the computer had Continue after a restart turned on at review time. */
  continueAfterRestart?: boolean;
  /** Set when the user explicitly selects a busy computer to force-update. */
  force?: boolean;
}

export type BatchPhase =
  | "queued"
  | "downloading"
  | "staged"
  | "installing"
  | "restarting"
  | "verified"
  | "failed"
  | "skipped"
  | "unconfirmed";

export interface BatchResult extends BatchComputer, Software {
  phase: BatchPhase;
  detail?: string;
  requestId?: string;
}

type Command = FleetUpdateRequest["command"];

export interface BatchRequestOptions {
  readonly force?: boolean;
  readonly expectContinueAfterRestart?: boolean;
}

export interface BatchConnection {
  primary: () => EnvironmentId | null;
  config: (id: EnvironmentId) =>
    | (Pick<ServerConfig, "fleetBatchUpdates" | "providers"> & {
        readonly settings?: Pick<ServerConfig["settings"], "continueAfterRestart">;
      })
    | null;
  request: (
    id: EnvironmentId,
    command: Command,
    reviewId?: string,
    options?: BatchRequestOptions,
  ) => Promise<FleetUpdateStatus>;
}

export interface BatchRunner extends BatchConnection {
  stopped: () => boolean;
  report: (row: BatchResult) => void;
  remember: (id: EnvironmentId, request: PendingRestart | null) => void;
  now: () => number;
  pause: () => Promise<void>;
}

export function batchKey(row: Pick<BatchResult, "id" | "key">) {
  return JSON.stringify([row.id, row.key]);
}

function blocked(status: FleetUpdateStatus, force = false) {
  if (hasPendingIdleUpdate(status.idleUpdate)) return "An update is already scheduled.";
  if (status.failedMoves?.length) return "Review unfinished moves on this computer.";
  if (status.lastRestart?.outcome === "restarting" || status.desktop?.stage === "restarting")
    return "Restart in progress.";
  if (status.desktop?.stage === "downloading") return "Download in progress.";
  if (force) {
    if (status.hardBlockers === undefined) return "This version can't force updates while busy.";
    if (status.hardBlockers.length) return `Busy with ${status.hardBlockers.join(", ")}.`;
    return null;
  }
  if (status.blockers.length) return `Busy with ${status.blockers.join(", ")}.`;
  return null;
}

export async function previewComputer(
  computer: BatchComputer,
  connection: BatchConnection,
  only?: BatchResult,
): Promise<BatchTarget> {
  const { id } = computer;
  const skip = (reason: string): BatchTarget => ({
    ...computer,
    reviewId: "",
    items: [],
    notes: [reason],
  });
  const config = connection.config(id);
  if (!config) return skip("Offline or still connecting.");
  if (!config.fleetBatchUpdates) return skip("This version can't check for active work.");
  let status: FleetUpdateStatus;
  try {
    status = await connection.request(id, { action: "inspect" });
  } catch {
    return skip("Couldn't check this computer.");
  }
  const fresh = connection.config(id);
  if (!status.reviewId || !fresh?.fleetBatchUpdates) return skip("Reconnect to check for updates.");
  const idleReason = blocked(status, false);
  const busyForceable =
    idleReason !== null && status.blockers.length > 0 && blocked(status, true) === null;
  if (idleReason && !busyForceable) return skip(idleReason);
  const notes: string[] = [];
  const items: BatchItem[] = [];
  const app = status.desktop;
  if (!only || only.key === "app") {
    if (app?.version && app.offerId && (app.stage === "available" || app.stage === "downloaded")) {
      if (!status.allowed)
        notes.push("Only the owner or a permitted device can update Threadlines.");
      else if (busyForceable && status.forceAllowed !== true)
        notes.push(
          "Update this computer or allow restarting with active work to force-update Threadlines.",
        );
      else if (app.checking) notes.push("Threadlines is checking for a newer version.");
      else
        items.push({
          kind: "app",
          key: "app",
          name: "Threadlines",
          current: app.currentVersion,
          version: app.version,
          channel: app.channel,
          offerId: app.offerId,
          staged: app.stage === "downloaded",
        });
    } else if (!app) notes.push("Manage Threadlines on this computer directly.");
    else if (app.stage === "checking" || app.stage === "error")
      notes.push("Threadlines hasn't confirmed an available version.");
  }
  for (const group of fleetAgents(fresh.providers)) {
    const candidate = group.candidate;
    const key = `agent:${group.key}`;
    if (!candidate || (only && only.key !== key)) continue;
    const name = formatProviderList([candidate]);
    if (!group.canUpdate) {
      notes.push(`Update ${name} separately.`);
      continue;
    }
    items.push({
      kind: "agent",
      key,
      name,
      current: candidate.version,
      version: candidate.versionAdvisory.latestVersion,
      candidate,
    });
  }
  if (only && items.some((item) => item.current !== only.current || item.version !== only.version))
    return skip("The offered version changed. Review this computer again.");
  if (!items.length) {
    if (busyForceable) {
      return skip(
        notes.length
          ? `${idleReason} ${notes.join(" ")}`
          : `${idleReason} ${only ? "This update is no longer offered." : "No updates available."}`,
      );
    }
    if (!notes.length)
      notes.push(only ? "This update is no longer offered." : "No updates available.");
  }
  const continueAfterRestart = status.continueAfterRestart ?? fresh.settings?.continueAfterRestart;
  return {
    ...computer,
    reviewId: status.reviewId,
    items,
    notes,
    ...(busyForceable ? { activeWork: [...status.blockers] } : {}),
    ...(continueAfterRestart !== undefined ? { continueAfterRestart } : {}),
  };
}

export function batchRow(
  host: BatchComputer,
  item: Software,
  phase: BatchPhase,
  detail?: string,
  requestId?: string,
): BatchResult {
  // Only display fields survive navigation. Never persist a provider configuration or command.
  const { key, name, current, version } = item;
  return {
    id: host.id,
    label: host.label,
    key,
    name,
    current,
    version,
    phase,
    ...(detail ? { detail } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

class Skip extends Error {}
class Unconfirmed extends Error {}

function matchesApp(item: BatchItem, status: FleetUpdateStatus, force = false) {
  const app = status.desktop;
  return (
    item.kind === "app" &&
    status.allowed &&
    (!force || status.forceAllowed === true) &&
    app?.offerId === item.offerId &&
    app.version === item.version &&
    app.channel === item.channel &&
    app.currentVersion === item.current
  );
}

export function restartOutcome(row: BatchResult, status: FleetUpdateStatus) {
  const last = status.lastRestart;
  if (
    !last ||
    last.requestId !== row.requestId ||
    last.version !== row.version ||
    last.outcome === "restarting"
  )
    return null;
  return last.outcome === "verified" && status.desktop?.currentVersion === row.version
    ? "verified"
    : "unconfirmed";
}

async function downloadOnce(
  host: BatchTarget,
  app: Extract<BatchItem, { kind: "app" }>,
  runner: BatchRunner,
) {
  const { id, reviewId } = host;
  const deadline = runner.now() + 15 * 60_000;
  let status: FleetUpdateStatus | null = null;
  try {
    status = await runner.request(
      id,
      { action: "download", offerId: app.offerId, version: app.version },
      reviewId,
      host.force ? { force: true } : undefined,
    );
  } catch (error) {
    if (isRefusal(error)) throw error;
    // The host may have started the download before the socket closed.
  }
  let lastContact = runner.now();
  while (!status || status.desktop?.stage === "downloading") {
    if (runner.stopped()) throw new Skip("Batch stopped. Check the download on this computer.");
    if (runner.now() >= deadline || runner.now() - lastContact >= FLEET_RECONNECT_WAIT_MS)
      throw new Unconfirmed("Couldn't confirm the download.");
    await runner.pause();
    if (!runner.config(id)) continue;
    try {
      status = await runner.request(id, { action: "status" }, reviewId);
      lastContact = runner.now();
    } catch (error) {
      if (isRefusal(error)) throw error;
    }
  }
  return status;
}

async function verifyRestart(row: BatchResult, runner: BatchRunner, deadline: number) {
  while (runner.now() < deadline) {
    if (runner.config(row.id)) {
      try {
        const status = await runner.request(row.id, { action: "status" });
        const outcome = restartOutcome(row, status);
        if (outcome) return outcome;
      } catch {
        /* The desktop stops its own server during installation. */
      }
    }
    await runner.pause();
  }
  return "unconfirmed";
}

/** Run only the reviewed items. A missing acknowledgement never triggers a second dispatch. */
export async function runBatch(
  targets: readonly BatchTarget[],
  primary: EnvironmentId,
  runner: BatchRunner,
) {
  const ordered = targets.toSorted((a, b) => Number(a.id === primary) - Number(b.id === primary));
  for (const host of ordered) {
    if (runner.stopped() || runner.primary() !== primary) return;
    const { id, reviewId, items } = host;
    const force = host.force === true;
    const app = items.find((item) => item.kind === "app");
    const agents = items.filter((item) => item.kind === "agent");
    let current: BatchItem | undefined;
    const completed = new Set<string>();
    const guard = () => {
      if (runner.stopped() || runner.primary() !== primary) throw new Skip("Batch stopped.");
      const config = runner.config(id);
      if (!config?.fleetBatchUpdates) throw new Skip("Computer disconnected.");
      return config;
    };
    const inspect = async () => {
      guard();
      const status = await runner.request(id, { action: "inspect" }, reviewId).catch(() => {
        throw new Skip("Couldn't check this computer. Review it again.");
      });
      guard();
      if (status.reviewId !== reviewId) throw new Skip("Connection changed. Review again.");
      const reason = blocked(status, force);
      if (reason) throw new Skip(reason);
      if (app && (!matchesApp(app, status, force) || status.desktop?.checking))
        throw new Skip("The Threadlines offer or permission changed.");
      if (
        force &&
        app &&
        host.continueAfterRestart === true &&
        status.continueAfterRestart === false
      )
        throw new Skip("Continue after a restart was turned off. Review again.");
      return status;
    };
    let sent = false;
    try {
      if (app) {
        current = app;
        const before = await inspect();
        if (before.desktop?.stage !== (app.staged ? "downloaded" : "available"))
          throw new Skip("The download changed. Review again.");
        if (!app.staged) {
          runner.report(batchRow(host, app, "downloading"));
          const status = await downloadOnce(host, app, runner);
          if (!matchesApp(app, status, force) || status.desktop?.stage !== "downloaded")
            throw new Error("Download not confirmed. Review this version again.");
        }
        runner.report(batchRow(host, app, "staged"));
      }
      for (const agent of agents) {
        current = agent;
        const status = await inspect();
        if (app && status.desktop?.stage !== "downloaded")
          throw new Skip("The downloaded update changed.");
        const input = confirmedAgentUpdate(agent.candidate, guard().providers);
        if (!input?.instanceId) throw new Skip("The agent update changed. Review again.");
        runner.report(batchRow(host, agent, "installing"));
        sent = true;
        const result = await runner.request(
          id,
          {
            action: "agent",
            provider: input.provider,
            instanceId: input.instanceId,
            currentVersion: agent.current,
            version: agent.version,
            ...(input.recipeDigest ? { recipeDigest: input.recipeDigest } : {}),
          },
          reviewId,
          force ? { force: true } : undefined,
        );
        sent = false;
        // Built-in installers can fetch a newer release from the registry.
        // Community installs are bound to the reviewed recipe.
        const installed = result.agentVersion;
        const expected = agent.version;
        const newer =
          installed &&
          !agent.candidate.community &&
          parseSemver(installed) &&
          parseSemver(expected) &&
          compareSemverVersions(installed, expected) >= 0;
        if (!installed || (installed.replace(/^v/, "") !== expected.replace(/^v/, "") && !newer)) {
          throw new Error(
            `Expected ${expected}. ${installed ? `The computer reported ${installed}.` : "Couldn't verify the installed version."}`,
          );
        }
        completed.add(agent.key);
        runner.report(batchRow(host, { ...agent, version: installed }, "verified"));
      }
      if (!app) continue;
      current = app;
      const ready = await inspect();
      if (ready.desktop?.stage !== "downloaded") throw new Skip("The downloaded update changed.");
      const requestId = randomUUIDv4Sync();
      const startedAt = runner.now();
      const row = batchRow(host, app, "restarting", undefined, requestId);
      runner.remember(id, { requestId, version: app.version, startedAt });
      runner.report(row);
      try {
        await runner.request(
          id,
          { action: "restart", offerId: app.offerId, version: app.version, requestId },
          reviewId,
          force
            ? {
                force: true,
                ...(host.continueAfterRestart === true ? { expectContinueAfterRestart: true } : {}),
              }
            : undefined,
        );
      } catch (error) {
        if (isRefusal(error)) {
          runner.remember(id, null);
          throw new Skip(error.message);
        }
        // A closed socket is expected. Only the target's next boot can confirm the result.
      }
      const outcome = await verifyRestart(row, runner, startedAt + FLEET_RECONNECT_WAIT_MS);
      if (outcome !== "verified") {
        runner.report({
          ...row,
          phase: "unconfirmed",
          detail: "Check the running version before continuing.",
        });
        return;
      }
      runner.remember(id, null);
      runner.report({ ...row, phase: "verified" });
    } catch (error) {
      const uncertain = error instanceof Unconfirmed || (sent && !isHostError(error));
      const skipped = error instanceof Skip || isRefusal(error);
      for (const item of items) {
        if (completed.has(item.key)) continue;
        if (item === current) {
          runner.report(
            batchRow(
              host,
              item,
              uncertain ? "unconfirmed" : skipped ? "skipped" : "failed",
              uncertain
                ? "Check the computer before continuing."
                : error instanceof Error
                  ? error.message
                  : "Couldn't check this update.",
            ),
          );
        } else
          runner.report(
            batchRow(
              host,
              item,
              "skipped",
              item.kind === "app" ? "Threadlines stayed open." : "An earlier step stopped.",
            ),
          );
      }
      if (uncertain) return;
    }
  }
}

function isHostError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "FleetUpdateError"
  );
}

function isRefusal(error: unknown): error is Error {
  return (
    isHostError(error) && error instanceof Error && "refused" in error && error.refused === true
  );
}

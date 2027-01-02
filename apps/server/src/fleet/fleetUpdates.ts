import { createHmac } from "node:crypto";
import {
  RELAY_DEVICE_SESSION_SUBJECT,
  ACP_REGISTRY_DRIVER_KIND,
  type FleetIdleTarget,
  type AuthSessionId,
  type FleetDesktopCommand,
  FleetDesktopStatus,
  FleetUpdateError,
  type FleetUpdateRequest,
  type FleetUpdateStatus,
  type OrchestrationThreadShell,
  type ProviderSession,
} from "@threadlines/contracts";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { parseLoopbackBridgeUrl } from "../computerUse/ComputerControlService.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { AcpRegistryAgents } from "../provider/acpRegistry/AcpRegistryAgents.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import { TerminalManager } from "../terminal/Services/Manager.ts";
import { ProviderMaintenanceRunner } from "../provider/providerMaintenanceRunner.ts";
import type { IdleUpdates, IdleJob } from "./idleUpdates.ts";
import { restartAdmission } from "./restartAdmission.ts";

const isFleetUpdateError = Schema.is(FleetUpdateError);
const bootId = randomUUIDv4Sync();
const failed = (message: string) => new FleetUpdateError({ message });
const decline = (message: string) => new FleetUpdateError({ message, refused: true });
const denied = () => decline("This device doesn't have permission to update Threadlines.");
const changed = () => decline("The available update changed. Review it again.");
const decodeReply = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.NullOr(FleetDesktopStatus),
  }),
);

export interface ArchivedMoveBlocker {
  readonly id: string;
  readonly title: string;
  readonly moving: boolean;
  readonly lastMoveOutcome: {
    readonly result: "not_moved" | "awaiting_approval";
    readonly reason?: string | undefined;
    readonly at: string;
  } | null;
}

export function restartBlockers(input: {
  threads: readonly Pick<
    OrchestrationThreadShell,
    | "id"
    | "title"
    | "session"
    | "voiceActive"
    | "verificationStatus"
    | "sideTurns"
    | "sideTurn"
    | "latestTurn"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingChildApproval"
    | "pendingSettingsChange"
    | "pendingSecretRequest"
    | "queuedFollowUps"
    | "pendingMove"
    | "move"
    | "lastMoveOutcome"
  >[];
  archivedMoves?: readonly ArchivedMoveBlocker[] | undefined;
  sessions: readonly Pick<
    ProviderSession,
    "threadId" | "status" | "activeTurnId" | "pendingBackgroundTaskCount"
  >[];
  downloadedAt: string | null;
  terminals: number;
  scheduled: boolean;
  incoming: boolean;
  updating: boolean;
}) {
  const running = new Set<string>();
  let background = false;
  let approvals = false;
  let moving = input.incoming;
  const movingIn: string[] = [];
  const failedMoves: Array<{ key: string; title: string }> = [];
  const approvalsIn: string[] = [];
  for (const thread of input.threads) {
    // Completed moves stay in projection_threads as read-only copies with move.movedAway set.
    if (thread.move?.movedAway) continue;
    const session = thread.session;
    if (
      session?.status === "starting" ||
      session?.status === "running" ||
      session?.activeTurnId ||
      thread.latestTurn?.state === "running" ||
      (thread.queuedFollowUps?.length ?? 0) > 0 ||
      thread.voiceActive ||
      thread.verificationStatus === "running" ||
      thread.sideTurn ||
      thread.sideTurns?.length
    ) {
      running.add(thread.id);
    }
    if ((session?.pendingBackgroundTaskCount ?? 0) > 0) background = true;
    if (
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.pendingChildApproval ||
      thread.pendingSettingsChange ||
      thread.pendingSecretRequest
    ) {
      approvals = true;
      approvalsIn.push(thread.title);
    }
    const threadMoving = Boolean(thread.move || thread.pendingMove);
    const last = thread.lastMoveOutcome;
    let awaitingApproval = false;
    if (last && last.result !== "moved" && input.downloadedAt && last.at >= input.downloadedAt) {
      if (last.result === "awaiting_approval") awaitingApproval = true;
      else if (last.reason !== "cancelled")
        failedMoves.push({ key: `${thread.id}:${last.at}`, title: thread.title });
    }
    if (threadMoving || awaitingApproval) {
      moving = true;
      movingIn.push(thread.title);
    }
  }
  for (const thread of input.archivedMoves ?? []) {
    let awaitingApproval = false;
    const last = thread.lastMoveOutcome;
    if (last && input.downloadedAt && last.at >= input.downloadedAt) {
      if (last.result === "awaiting_approval") awaitingApproval = true;
      else if (last.reason !== "cancelled")
        failedMoves.push({ key: `${thread.id}:${last.at}`, title: thread.title });
    }
    if (thread.moving || awaitingApproval) {
      moving = true;
      movingIn.push(thread.title);
    }
  }
  for (const session of input.sessions) {
    if (session.status === "running" || session.status === "connecting" || session.activeTurnId)
      running.add(session.threadId);
    if ((session.pendingBackgroundTaskCount ?? 0) > 0) background = true;
  }
  const reasons: string[] = [];
  const hardReasons: string[] = [];
  if (running.size) {
    const titles = input.threads
      .filter((thread) => running.has(thread.id))
      .map((thread) => thread.title)
      .slice(0, 3);
    const count = running.size === 1 ? "1 active thread" : `${running.size} active threads`;
    reasons.push(titles.length ? `${count} (${titles.join(", ")})` : count);
  }
  if (background) reasons.push("background tasks");
  if (approvals)
    reasons.push(`pending approvals or replies (${approvalsIn.slice(0, 3).join(", ")})`);
  if (input.scheduled) reasons.push("scheduled work");
  if (moving) {
    const titles = movingIn.filter(Boolean).slice(0, 3);
    const reason = titles.length
      ? `unfinished transfers (${titles.join(", ")})`
      : "unfinished transfers";
    reasons.push(reason);
    hardReasons.push(reason);
  }
  if (input.terminals)
    reasons.push(
      input.terminals === 1
        ? "1 terminal that may be busy"
        : `${input.terminals} terminals that may be busy`,
    );
  if (input.updating) {
    reasons.push("an agent update");
    hardReasons.push("an agent update");
  }
  return { blockers: reasons, hardBlockers: hardReasons, failedMoves };
}

type Session = { readonly sessionId: AuthSessionId; readonly role: "owner" | "client" };

export function updateAccess(sql: SqlClient.SqlClient, session: Session) {
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const read = Effect.gen(function* () {
    const rows = yield* sql<{
      id: AuthSessionId;
      role: string;
      allowed: number;
    }>`
      SELECT session_id AS id, role, allow_app_updates AS allowed
      FROM auth_sessions
      WHERE revoked_at IS NULL AND expires_at > ${yield* now} AND role IN ('owner','client')
      AND (session_id = ${session.sessionId} OR (role = 'client' AND allow_app_updates = 1))`;
    const current = rows.find((row) => row.id === session.sessionId);
    if (!current || current.role !== session.role) return yield* denied();
    if (session.role === "owner") {
      const grants = rows.filter((row) => row.role === "client").map((row) => row.id);
      return {
        allowed: true,
        forceAllowed: true,
        grants,
        forceGrants: grants,
      };
    }
    const allowed = current.allowed === 1;
    return {
      allowed,
      forceAllowed: allowed,
    };
  });
  const set = (id: AuthSessionId, allowed?: boolean, forceAllowed?: boolean) =>
    Effect.gen(function* () {
      if (session.role !== "owner") return yield* denied();
      if (allowed === undefined && forceAllowed === undefined) return yield* denied();
      if (allowed === false && forceAllowed === true) return yield* denied();
      const at = yield* now;
      const rows =
        allowed === undefined
          ? // Legacy .483-.486 clients toggling only forceAllowed never change allow_app_updates.
            forceAllowed
            ? yield* sql`SELECT session_id FROM auth_sessions
              WHERE session_id = ${id} AND role = 'client' AND subject IN ('one-time-token', ${RELAY_DEVICE_SESSION_SUBJECT})
              AND allow_app_updates = 1 AND expires_at > ${at} AND revoked_at IS NULL
              AND EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${session.sessionId}
                AND role = 'owner' AND revoked_at IS NULL AND expires_at > ${at})`
            : yield* sql`SELECT session_id FROM auth_sessions
              WHERE session_id = ${id} AND role = 'client' AND subject IN ('one-time-token', ${RELAY_DEVICE_SESSION_SUBJECT})
              AND expires_at > ${at} AND revoked_at IS NULL
              AND EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${session.sessionId}
                AND role = 'owner' AND revoked_at IS NULL AND expires_at > ${at})`
          : yield* sql`UPDATE auth_sessions SET allow_app_updates = ${allowed ? 1 : 0}, allow_force_app_updates = ${allowed ? 1 : 0}
            WHERE session_id = ${id} AND role = 'client' AND subject IN ('one-time-token', ${RELAY_DEVICE_SESSION_SUBJECT})
            AND expires_at > ${at} AND revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM auth_sessions WHERE session_id = ${session.sessionId}
              AND role = 'owner' AND revoked_at IS NULL AND expires_at > ${at})
            RETURNING session_id`;
      if (!rows.length) return yield* denied();
    });
  return { read, set };
}

/**
 * The restarts asked for and how each ended. `settled` hears each outcome
 * once, when a fresh backend first works it out.
 */
export function restartHistory(
  sql: SqlClient.SqlClient,
  boot: string,
  settled: (outcome: "verified" | "unconfirmed") => Effect.Effect<void> = () => Effect.void,
) {
  const record = (requestId: string, version: string) =>
    Effect.gen(function* () {
      const rows = yield* sql`INSERT INTO fleet_restarts(request_id,version,boot_id,outcome)
      VALUES (${requestId},${version},${boot},'restarting')
      ON CONFLICT(request_id) DO NOTHING RETURNING request_id`;
      if (!rows.length)
        return yield* failed("This restart was already requested. Check the running version.");
    });
  const read = (running: string) =>
    Effect.gen(function* () {
      // Only a fresh backend can verify a restart. Keep that first result even
      // if a later local upgrade changes the installed version again.
      const ended = yield* sql<{ outcome: "verified" | "unconfirmed" }>`
      UPDATE fleet_restarts SET outcome = CASE WHEN version = ${running} THEN 'verified' ELSE 'unconfirmed' END
      WHERE boot_id <> ${boot} AND outcome = 'restarting' RETURNING outcome`;
      yield* Effect.forEach(ended, ({ outcome }) => settled(outcome), { discard: true });
      const rows = yield* sql<NonNullable<FleetUpdateStatus["lastRestart"]>>`
      SELECT request_id AS "requestId", version, outcome FROM fleet_restarts WHERE outcome <> 'refused' ORDER BY rowid DESC LIMIT 1`;
      return rows[0] ?? null;
    });
  return { record, read };
}

export function activeSqlWork(sql: SqlClient.SqlClient, downloadedAt: string | null = null) {
  return Effect.gen(function* () {
    const active = yield* sql<{ scheduled: number; incoming: number }>`
      SELECT EXISTS(SELECT 1 FROM scheduled_runs WHERE status IN ('launching','queued','started')) AS scheduled,
        EXISTS(SELECT 1 FROM link_moves WHERE status NOT IN ('committed','aborted')
          OR (status = 'committed' AND (stage IS NULL OR stage <> 'arrived'))) AS incoming`;
    const archivedRows = yield* sql<{
      id: string;
      title: string;
      moving: number;
      result: string | null;
      reason: string | null;
      at: string | null;
    }>`
      SELECT
        thread_id AS "id",
        title,
        (pending_move_json IS NOT NULL
          OR (move_json IS NOT NULL AND json_valid(move_json) AND json_extract(move_json, '$.movedAway') IS NULL)) AS "moving",
        CASE WHEN last_move_outcome_json IS NOT NULL AND json_valid(last_move_outcome_json)
          THEN json_extract(last_move_outcome_json, '$.result') END AS "result",
        CASE WHEN last_move_outcome_json IS NOT NULL AND json_valid(last_move_outcome_json)
          THEN json_extract(last_move_outcome_json, '$.reason') END AS "reason",
        CASE WHEN last_move_outcome_json IS NOT NULL AND json_valid(last_move_outcome_json)
          THEN json_extract(last_move_outcome_json, '$.at') END AS "at"
      FROM projection_threads
      WHERE deleted_at IS NULL
        AND archived_at IS NOT NULL
        AND (
          pending_move_json IS NOT NULL
          OR (move_json IS NOT NULL AND json_valid(move_json) AND json_extract(move_json, '$.movedAway') IS NULL)
          OR (
            ${downloadedAt !== null ? 1 : 0} = 1
            AND (move_json IS NULL OR (json_valid(move_json) AND json_extract(move_json, '$.movedAway') IS NULL))
            AND last_move_outcome_json IS NOT NULL
            AND json_valid(last_move_outcome_json)
            AND json_extract(last_move_outcome_json, '$.result') IN ('not_moved', 'awaiting_approval')
            AND json_extract(last_move_outcome_json, '$.at') >= ${downloadedAt ?? ""}
          )
        )`;
    const archivedMoves: ArchivedMoveBlocker[] = archivedRows.map((row) => ({
      id: row.id,
      title: row.title,
      moving: !!row.moving,
      lastMoveOutcome:
        (row.result === "not_moved" || row.result === "awaiting_approval") &&
        typeof row.at === "string"
          ? {
              result: row.result,
              ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
              at: row.at,
            }
          : null,
    }));
    return {
      scheduled: !!active[0]?.scheduled,
      incoming: !!active[0]?.incoming,
      archivedMoves,
    };
  });
}

export const makeFleetUpdates = (session: Session, idle: IdleUpdates) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const environment = yield* ServerEnvironment;
    const sql = yield* SqlClient.SqlClient;
    const snapshots = yield* ProjectionSnapshotQuery;
    const providers = yield* ProviderService;
    const registry = yield* ProviderRegistry;
    const serverSettings = yield* ServerSettingsService;
    const terminals = yield* TerminalManager;
    const maintenance = yield* AcpRegistryAgents;
    const runner = yield* ProviderMaintenanceRunner;
    const readContinueAfterRestart = serverSettings.readStored.pipe(
      Effect.map((settings) => settings.continueAfterRestart),
      Effect.orElseSucceed(() => false),
    );
    // A socket can reconnect while other computers update. Keep a review
    // valid only for this server run and the same authenticated pairing.
    const reviewId = createHmac("sha256", bootId).update(session.sessionId).digest("hex");
    const access = updateAccess(sql, session);
    const analytics = yield* Effect.serviceOption(AnalyticsService);
    const count = (event: string, properties: Record<string, string | number | boolean>) =>
      Option.isSome(analytics)
        ? analytics.value.record(event, properties).pipe(Effect.ignoreCause)
        : Effect.void;
    const countFinished = (
      target: "app" | "agent",
      outcome: "updated" | "failed" | "refused" | "unconfirmed",
      when?: "now",
    ) => count("fleet.update.finished", { target, outcome, ...(when ? { when } : {}) });
    // Whether it waited for the computer to be idle isn't known after the
    // restart: fleet.update.restarting said so before it.
    const history = restartHistory(sql, bootId, (outcome) =>
      countFinished("app", outcome === "verified" ? "updated" : outcome),
    );
    const url = parseLoopbackBridgeUrl(config.desktopControlUrl);
    const token = config.desktopControlToken;
    const supported = !!url && !!token;

    const refused = changed();
    const bridge = (command: FleetDesktopCommand, expiresAt = Infinity) =>
      Effect.tryPromise({
        try: async () => {
          const response = await fetch(`${url}/v1/updates`, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify({ command, validUntil: Math.min(expiresAt, Date.now() + 4000) }),
            signal: AbortSignal.timeout(5000),
          });
          if (!response.ok) throw refused;
          return decodeReply(await response.json()).result;
        },
        catch: (error) =>
          isFleetUpdateError(error) ? error : failed("Couldn't reach the desktop updater."),
      });

    const inspect = (desktop: FleetDesktopStatus | null, stopTerminals = false) =>
      Effect.gen(function* () {
        if (!terminals.restartBlockerCount)
          return {
            blockers: ["unknown terminal activity"],
            hardBlockers: ["unknown terminal activity"],
            failedMoves: [],
          };
        const shell = yield* snapshots.getShellSnapshot({ includeRepositoryIdentities: false });
        const downloadedAt = desktop?.downloadedAt ?? null;
        const active = yield* activeSqlWork(sql, downloadedAt);
        return restartBlockers({
          threads: shell.threads,
          archivedMoves: active.archivedMoves,
          sessions: yield* providers.listSessions(),
          downloadedAt,
          scheduled: active.scheduled,
          incoming: active.incoming,
          terminals: stopTerminals ? 0 : yield* terminals.restartBlockerCount,
          updating: (yield* registry.getProviders).some(
            (provider) =>
              provider.updateState?.status === "queued" ||
              provider.updateState?.status === "running",
          ),
        });
      }).pipe(
        Effect.timeout("4 seconds"),
        Effect.catchCause(() =>
          Effect.succeed({
            blockers: ["unconfirmed activity"],
            hardBlockers: ["unconfirmed activity"],
            failedMoves: [],
          }),
        ),
      );

    const inspectIdle = (desktop: FleetDesktopStatus | null, stopTerminals = false) =>
      Effect.gen(function* () {
        const revision = restartAdmission.idleRevision();
        const criticalRevision = restartAdmission.criticalIdleRevision();
        const work = yield* inspect(desktop, stopTerminals);
        const criticalChanged =
          criticalRevision === null || criticalRevision !== restartAdmission.criticalIdleRevision();
        if (criticalChanged && !work.hardBlockers.length) {
          return {
            ...work,
            blockers: work.blockers.length
              ? [...work.blockers, "new work on this computer"]
              : ["new work on this computer"],
            hardBlockers: ["new work on this computer"],
          };
        }
        if (
          !work.blockers.length &&
          (revision === null || revision !== restartAdmission.idleRevision())
        ) {
          return {
            ...work,
            blockers: ["new work on this computer"],
            hardBlockers: ["new work on this computer"],
          };
        }
        return work;
      });

    const requireReady = (desktop: FleetDesktopStatus | null, force: boolean) =>
      Effect.gen(function* () {
        const work = yield* inspectIdle(desktop);
        if (force) {
          if (restartAdmission.restarting) return yield* decline("This computer is restarting.");
          const criticalRevision = restartAdmission.criticalIdleRevision();
          if (criticalRevision === null || work.hardBlockers.length || work.failedMoves.length)
            return yield* decline(
              "This computer has work that can't be interrupted. Review it before updating.",
            );
          return () => !idle.active && criticalRevision === restartAdmission.criticalIdleRevision();
        }
        const revision = restartAdmission.idleRevision();
        if (revision === null || work.blockers.length || work.failedMoves.length)
          return yield* decline("This computer is busy. Review its work before updating.");
        // Check again after the permission and provider reads. Work may have
        // started while those queries were running.
        return () => !idle.active && revision === restartAdmission.idleRevision();
      });

    const restart = (
      command: Extract<FleetDesktopCommand, { action: "restart" }>,
      desktop: FleetDesktopStatus,
      keepThreads: readonly string[],
      options: {
        readonly force?: boolean;
        readonly expectContinueAfterRestart?: boolean;
        readonly job?: IdleJob;
      } = {},
    ) =>
      Effect.gen(function* () {
        const job = options.job;
        const force = options.force === true && !job;
        const release = force
          ? yield* restartAdmission.reserveWhenClear(1_000)
          : restartAdmission.reserve();
        if (!release) {
          if (job) {
            job.quiet(null);
            return desktop;
          }
          return yield* decline(
            restartAdmission.restarting
              ? "This computer is already restarting."
              : force
                ? "Work is starting on this computer. Try again in a moment."
                : "Work started on this computer. Review it again.",
          );
        }
        let stopping = false;
        return yield* Effect.gen(function* () {
          const { blockers, hardBlockers, failedMoves } = yield* inspect(
            desktop,
            job?.stopTerminals,
          ).pipe(Effect.interruptible);
          if (job && (blockers.length || failedMoves.length)) {
            job.quiet(null);
            return desktop;
          }
          if (failedMoves.some((move) => !keepThreads.includes(move.key))) {
            return yield* decline(
              "A thread didn't move. Review the threads staying on this computer.",
            );
          }
          if (force) {
            if (hardBlockers.length)
              return yield* decline(`Restart blocked by ${hardBlockers.join(", ")}.`);
            if (options.expectContinueAfterRestart && !(yield* readContinueAfterRestart)) {
              return yield* decline(
                "Continue after a restart was turned off on this computer. Review it again.",
              );
            }
          } else if (blockers.length) {
            return yield* decline(`Restart blocked by ${blockers.join(", ")}.`);
          }
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* history.record(command.requestId, command.version);
              const live = yield* access.read;
              if (!live.allowed) return yield* denied();
              if (job ? !job.claim() : idle.active)
                return yield* decline("Review the scheduled update again.");
            }),
          );
          let rejected = false;
          const result = yield* bridge(command, job?.expiresAt).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                rejected = error === refused;
              }),
            ),
            Effect.onExit((exit) => {
              if (exit._tag === "Success" && exit.value?.stage === "restarting") {
                stopping = true;
                return Effect.void;
              }
              // Only a positive pre-dispatch refusal can release a scheduled
              // receipt for another attempt. Keep every uncertain receipt.
              if (job && exit._tag === "Success" && exit.value?.deferredByCheck) {
                return sql`DELETE FROM fleet_restarts WHERE request_id=${command.requestId} AND boot_id=${bootId} AND outcome='restarting'`.pipe(
                  Effect.orDie,
                );
              }
              const outcome = rejected || exit._tag === "Success" ? "refused" : "unconfirmed";
              return sql`UPDATE fleet_restarts SET outcome = ${outcome} WHERE request_id = ${command.requestId}`.pipe(
                Effect.ignore,
                // A scheduled one is counted as its job ends (idleUpdates.ts).
                Effect.andThen(job ? Effect.void : countFinished("app", outcome, "now")),
              );
            }),
          );
          if (job && result?.deferredByCheck) {
            job.deferForCheck();
            return result;
          }
          if (!result || !stopping)
            return yield* decline("The desktop did not start the update. Review it again.");
          yield* count("fleet.update.restarting", {
            when: job ? "idle" : "now",
            forced: force && blockers.length > 0,
          });
          return result;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!stopping) release();
            }),
          ),
        );
      }).pipe(Effect.uninterruptible);

    type AgentTarget = Extract<FleetIdleTarget, { kind: "agent" }>;
    const agentOffer = (target: AgentTarget) =>
      Effect.gen(function* () {
        if (target.provider === ACP_REGISTRY_DRIVER_KIND) return null;
        const providers = yield* registry.getProviders;
        const current = providers.find((p) => p.instanceId === target.instanceId);
        const offer = current?.versionAdvisory;
        // A refresh can publish the base snapshot before the registry responds.
        if (
          current?.enabled &&
          current.driver === target.provider &&
          current.version === target.currentVersion &&
          (!offer || offer.status === "unknown")
        )
          return undefined;
        if (
          !current?.enabled ||
          !current.installed ||
          current.community ||
          current.driver !== target.provider ||
          current.version !== target.currentVersion ||
          offer?.status !== "behind_latest" ||
          !offer.canUpdate ||
          !offer.canUpdateWhenIdle ||
          !offer.updateCommand ||
          offer.latestVersion !== target.version
        )
          return null;
        if (
          providers.some(
            (p) =>
              p.enabled &&
              p.driver === target.provider &&
              p.versionAdvisory?.status === "behind_latest" &&
              (!p.versionAdvisory.canUpdateWhenIdle ||
                p.versionAdvisory.updateCommand !== offer.updateCommand ||
                p.versionAdvisory.latestVersion !== target.version),
          )
        )
          return null;
        return offer.updateCommand;
      });

    const permitted = (job: IdleJob) =>
      access.read.pipe(
        Effect.match({
          onFailure: (error) => {
            if (isFleetUpdateError(error)) job.finish("revoked");
            else job.quiet(null, "a fresh permission check");
            return false;
          },
          onSuccess: (permission) => {
            if (job.target.kind === "app" && !permission.allowed) job.finish("revoked");
            return job.pending;
          },
        }),
      );

    const poll =
      (channel: FleetDesktopStatus["channel"] | null, agentCommand: string | null) =>
      (job: IdleJob) =>
        Effect.gen(function* () {
          if (!(yield* permitted(job))) return;
          const target = job.target;
          let desktop: FleetDesktopStatus | null = null;
          if (target.kind === "app") {
            desktop = yield* bridge({ action: "status" }).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            // A transient outage cannot authorize an install or undo the request.
            if (!desktop) {
              job.quiet(null, "the desktop updater");
              return;
            }
            if (
              desktop.offerId !== target.offerId ||
              desktop.version !== target.version ||
              desktop.currentVersion !== target.currentVersion ||
              desktop.channel !== channel
            )
              return job.finish("changed");
            if (
              desktop.checking ||
              desktop.stage === "checking" ||
              (desktop.stage === "error" && desktop.error === "check") ||
              desktop.stage === "downloading"
            ) {
              job.quiet(
                null,
                desktop.stage === "downloading" ? "the download" : "a fresh update check",
              );
              return;
            }
            if (desktop.stage === "downloaded") job.downloadReady();
            if (
              desktop.stage !== "downloaded" &&
              (desktop.stage !== "available" || job.phase === "downloading")
            )
              return job.finish("failed");
          } else {
            const current = yield* agentOffer(target);
            if (current === undefined) {
              job.quiet(null, "a fresh agent check");
              return;
            }
            if (!agentCommand || current !== agentCommand) return job.finish("changed");
          }
          const work = yield* inspectIdle(desktop, job.stopTerminals);
          const revision = restartAdmission.idleRevision();
          const waitingFor = work.failedMoves.length
            ? "an unfinished move"
            : work.blockers.join(", ");
          if (!job.quiet(waitingFor ? null : revision, waitingFor)) return;
          if (!(yield* permitted(job)) || revision !== restartAdmission.idleRevision()) return;
          if (target.kind === "agent" && agentCommand) {
            // The package lock may take time. Claim only after the lock is held
            // and the request, permission and quiet period still apply.
            const claim = Effect.gen(function* () {
              if (!job.pending) return false;
              const current = yield* agentOffer(target);
              if (current === undefined) {
                job.quiet(null, "a fresh agent check");
                return false;
              }
              if (current !== agentCommand) {
                job.finish("changed");
                return false;
              }
              const fresh = yield* inspectIdle(null);
              if (
                !(yield* permitted(job)) ||
                fresh.blockers.length ||
                fresh.failedMoves.length ||
                revision !== restartAdmission.idleRevision()
              ) {
                job.quiet(null);
                return false;
              }
              return job.claim();
            });
            const result = yield* runner.updateProvider({
              provider: target.provider,
              instanceId: target.instanceId,
              whenIdle: { version: target.version, command: agentCommand, claim },
            });
            if (job.phase !== "installing") return;
            const installed = result.providers.find((p) => p.instanceId === target.instanceId);
            job.finish(
              installed?.updateState?.status === "succeeded" &&
                installed.version?.replace(/^v/, "") === target.version
                ? "updated"
                : "failed",
            );
          } else if (target.kind === "app" && desktop) {
            const offer = { version: target.version, offerId: target.offerId };
            if (desktop.stage === "available") {
              if (!job.startDownload()) return job.finish("changed");
              const started = yield* bridge({ action: "download", ...offer }, job.expiresAt);
              if (started?.deferredByCheck) job.deferForCheck();
              else job.quiet(null);
            } else {
              yield* restart(
                { action: "restart", requestId: job.requestId, ...offer },
                desktop,
                [],
                { job },
              );
            }
          }
        });

    const run = ({
      environmentId,
      command,
      reviewId: expectedReview,
      keepThreads = [],
      force = false,
      expectContinueAfterRestart = false,
    }: FleetUpdateRequest): Effect.Effect<FleetUpdateStatus | null, FleetUpdateError> =>
      Effect.gen(function* () {
        if (environmentId !== (yield* environment.getEnvironmentId)) return yield* changed();
        if (expectedReview !== undefined && expectedReview !== reviewId)
          return yield* decline("The connection changed. Review this computer again.");
        const permission = yield* access.read;
        const response = () => ({
          desktop: null,
          ...permission,
          ...idle.status(session),
          blockers: [],
          lastRestart: null,
        });
        if (command.action === "cancelIdle") {
          if (!idle.cancel(session, command.requestId))
            return yield* decline("This update can no longer be canceled by this device.");
          return response();
        }
        if (command.action === "schedule") {
          const target = command.target;
          let desktop: FleetDesktopStatus | null = null;
          let agentCommand: string | null = null;
          if (target.kind === "app") {
            if (!supported || !permission.allowed) return yield* denied();
            desktop = yield* bridge({ action: "status" });
            if (
              !desktop ||
              desktop.checking ||
              !["available", "downloaded"].includes(desktop.stage) ||
              desktop.offerId !== target.offerId ||
              desktop.version !== target.version ||
              desktop.currentVersion !== target.currentVersion
            )
              return yield* changed();
          } else {
            agentCommand = (yield* agentOffer(target)) ?? null;
            if (!agentCommand) return yield* changed();
          }
          const live = yield* access.read;
          if (target.kind === "app" && !live.allowed) return yield* denied();
          if (restartAdmission.restarting) return yield* decline("This computer is restarting.");
          const error = idle.schedule(
            session,
            command,
            poll(desktop?.channel ?? null, agentCommand),
          );
          if (error) return yield* error;
          yield* count("fleet.update.scheduled", { target: target.kind, hours: command.hours });
          return { ...response(), desktop };
        }
        if (command.action === "inspect") {
          // Agent maintenance only needs the server. An unavailable updater
          // removes the desktop offer without hiding the agent offers.
          const desktop = supported
            ? yield* bridge({ action: "status" }).pipe(Effect.catch(() => Effect.succeed(null)))
            : null;
          const work = yield* inspectIdle(desktop);
          return {
            reviewId,
            desktop,
            ...idle.status(session),
            allowed: permission.allowed,
            forceAllowed: permission.forceAllowed,
            ...work,
            continueAfterRestart: yield* readContinueAfterRestart,
            lastRestart: desktop ? yield* history.read(desktop.currentVersion) : null,
          };
        }
        if (
          idle.active &&
          (command.action === "agent" ||
            command.action === "restart" ||
            command.action === "download")
        )
          return yield* decline("Cancel the scheduled update first.");
        if (command.action === "agent") {
          // This is the same permission as server.updateProvider. App grants
          // are separate. Never accept an install command from the caller.
          if (!expectedReview) return yield* changed();
          const desktop = supported
            ? yield* bridge({ action: "status" }).pipe(Effect.catch(() => Effect.succeed(null)))
            : null;
          const stillReady = yield* requireReady(desktop, force);
          yield* access.read;
          const current = (yield* registry.getProviders).find(
            (provider) => provider.instanceId === command.instanceId,
          );
          if (
            !current?.enabled ||
            current.driver !== command.provider ||
            (current.version ?? null) !== command.currentVersion ||
            current.versionAdvisory?.status !== "behind_latest" ||
            !current.versionAdvisory.canUpdate ||
            !current.versionAdvisory.updateCommand ||
            current.versionAdvisory.latestVersion !== command.version ||
            current.community?.updateCandidate?.recipeDigest !== command.recipeDigest
          )
            return yield* changed();
          if (!stillReady())
            return yield* decline("Work started on this computer. Review it again.");
          const result = yield* maintenance
            .updateProvider({
              provider: command.provider,
              instanceId: command.instanceId,
              ...(command.recipeDigest ? { recipeDigest: command.recipeDigest } : {}),
            })
            .pipe(
              Effect.mapError((error) => failed(error.reason)),
              Effect.tapError(() => countFinished("agent", "failed", "now")),
            );
          const updated = result.providers.find(
            (provider) => provider.instanceId === command.instanceId,
          );
          const succeeded = updated?.updateState?.status === "succeeded" && !!updated.version;
          yield* countFinished("agent", succeeded ? "updated" : "failed", "now");
          if (updated?.updateState?.status !== "succeeded" || !updated.version) {
            return yield* failed(
              updated?.updateState?.message || "The agent update was not confirmed.",
            );
          }
          return {
            reviewId,
            desktop: null,
            allowed: permission.allowed,
            forceAllowed: permission.forceAllowed,
            agentVersion: updated.version,
            blockers: [],
            lastRestart: null,
          };
        }
        if (!supported) return command.action === "status" ? response() : null;
        if (command.action !== "status" && !permission.allowed) return yield* denied();
        // Revoking a pairing's update permission must work even if the updater is down.
        if (command.action === "access") {
          yield* access.set(command.sessionId, command.allowed, command.forceAllowed);
          if (command.allowed === false) idle.revoke(command.sessionId);
          return { desktop: null, ...(yield* access.read), blockers: [], lastRestart: null };
        }
        let desktop = yield* bridge({ action: "status" }).pipe(
          Effect.catch((error) =>
            command.action === "status" && (permission.grants || idle.active)
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        );
        if (!desktop) return response();
        if (command.action !== "status") {
          if (desktop.checking)
            return yield* decline(
              "Threadlines is checking for a newer version. Try again shortly.",
            );
          if (
            command.action !== "check" &&
            (desktop.offerId !== command.offerId ||
              desktop.version !== command.version ||
              desktop.stage !== (command.action === "download" ? "available" : "downloaded"))
          )
            return yield* changed();
          const stillReady =
            expectedReview && command.action === "download"
              ? yield* requireReady(desktop, force)
              : null;
          const live = yield* access.read;
          if (!live.allowed) return yield* denied();
          if (stillReady && !stillReady())
            return yield* decline("Work started on this computer. Review it again.");
          desktop =
            command.action === "restart"
              ? yield* restart(command, desktop, expectedReview ? [] : keepThreads, {
                  force,
                  expectContinueAfterRestart,
                })
              : yield* bridge(command);
          if (desktop?.deferredByCheck)
            return yield* decline("The desktop is checking for updates. Review it again.");
          if (!desktop) return yield* changed();
        }
        const lastRestart = yield* history.read(desktop.currentVersion);
        const readyForRestart = permission.allowed && desktop.stage === "downloaded";
        const work = readyForRestart ? yield* inspectIdle(desktop) : { blockers: [] };
        const continueAfterRestart = readyForRestart ? yield* readContinueAfterRestart : undefined;
        return {
          desktop,
          ...permission,
          ...work,
          ...(continueAfterRestart !== undefined ? { continueAfterRestart } : {}),
          ...idle.status(session),
          lastRestart,
        };
      }).pipe(
        Effect.mapError((error) =>
          isFleetUpdateError(error)
            ? error
            : failed("Couldn't verify the update on this computer."),
        ),
      );
    return { supported, run };
  });

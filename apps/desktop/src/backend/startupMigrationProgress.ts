/**
 * Line-buffered parser and accumulator for server database migration logs.
 *
 * The backend runs SQLite migrations synchronously before HTTP starts listening
 * and writes structured lines to stdout. Feeding chunks here line-by-line avoids
 * losing early or late migration timings when the 8 KB crash-report tail wraps,
 * and accumulates committed steps across startup attempts so telemetry still
 * reflects a migration that committed on attempt 1 before readiness succeeded
 * on attempt 2.
 *
 * It also follows the compaction that can run before the migrations. That one
 * is not a migration and never counts as one in the telemetry.
 */

import {
  DATABASE_COMPACTION_FINISHED_LOG_PREFIX,
  DATABASE_COMPACTION_RUNNING_LOG_PREFIX,
  MIGRATIONS_COMPLETE_LOG_PREFIX,
  MIGRATION_FINISHED_LOG_PREFIX,
  MIGRATION_RUNNING_LOG_PREFIX,
} from "@threadlines/contracts";
import * as Option from "effect/Option";

export interface RunningMigrationInfo {
  readonly id: number;
  readonly name: string;
  /** Global latest migration id in the server's registry. */
  readonly total: number;
  /** 1-based index within the pending migrations of this launch, when logged. */
  readonly step?: number | undefined;
  /** Total pending migrations in this launch, when logged. */
  readonly pendingTotal?: number | undefined;
}

export interface StartupMigrationTelemetrySummary {
  readonly migrationsRun: number;
  readonly migrationDurationMs: number;
  readonly slowestMigrationId?: number | undefined;
  readonly slowestMigrationMs?: number | undefined;
}

export interface StartupMigrationSnapshot {
  readonly running: Option.Option<RunningMigrationInfo>;
  readonly completedInCurrentRun: number;
  readonly pendingTotal?: number | undefined;
  readonly allFinishedInCurrentRun: boolean;
  readonly telemetry: StartupMigrationTelemetrySummary;
  /** The database is being created: this launch ran its very first migration. */
  readonly newDatabase: boolean;
  /** The server is compacting the database, before it opens it. */
  readonly compacting: boolean;
  /** How long this run's compaction took. 0 until it finished, or without one. */
  readonly compactionMs: number;
}

/** Drops the colour codes the server's pretty logger writes around its output. */
export const stripAnsiEscapes = (text: string): string =>
  text.replaceAll("\u001b", "").replace(/\[[0-9;]*m/g, "");

const MIGRATION_RUNNING_PATTERN = new RegExp(
  `${MIGRATION_RUNNING_LOG_PREFIX}(\\d+)_(\\S+) \\((?:\\d+) of (\\d+)\\)(?: \\[step (\\d+) of (\\d+)\\])?`,
);

const MIGRATION_FINISHED_PATTERN = new RegExp(
  `${MIGRATION_FINISHED_LOG_PREFIX}(\\d+)_(\\S+) in ([^\\n]+)`,
);

const COMPACTION_FINISHED_PATTERN = new RegExp(
  `${DATABASE_COMPACTION_FINISHED_LOG_PREFIX}[^(]*\\((\\d+)ms\\)`,
);

const EXPLICIT_MILLIS_PATTERN = /\((\d+)ms,\s*CPU\b/i;

/**
 * Parses a human duration like `6s 474ms`, `1m 12s 50ms`, `42ms`, `under 1ms`,
 * or an explicit `(6474ms, CPU ...)` suffix into whole milliseconds.
 */
export function parseMigrationDurationMillis(raw: string): number | undefined {
  const explicitMatch = raw.match(EXPLICIT_MILLIS_PATTERN);
  if (explicitMatch?.[1] !== undefined) {
    const parsed = Number(explicitMatch[1]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }

  const head = raw.split("(")[0]?.trim() ?? "";
  if (head.length === 0) return undefined;
  if (/^under\s+1ms$/i.test(head)) return 0;

  let totalMs = 0;
  let matchedAny = false;
  const unitPattern = /(\d+(?:\.\d+)?)\s*(h|m|s|ms|us|µs|ns)\b/gi;
  for (const match of head.matchAll(unitPattern)) {
    const value = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    if (!Number.isFinite(value) || unit === undefined) continue;
    matchedAny = true;
    switch (unit) {
      case "h":
        totalMs += value * 3_600_000;
        break;
      case "m":
        totalMs += value * 60_000;
        break;
      case "s":
        totalMs += value * 1_000;
        break;
      case "ms":
        totalMs += value;
        break;
      case "us":
      case "µs":
        totalMs += value / 1_000;
        break;
      case "ns":
        totalMs += value / 1_000_000;
        break;
    }
  }

  return matchedAny ? Math.round(totalMs) : undefined;
}

export class StartupMigrationTracker {
  private readonly lineBuffers: Record<"stdout" | "stderr", string> = {
    stdout: "",
    stderr: "",
  };
  private running: RunningMigrationInfo | null = null;
  private completedInCurrentRun = 0;
  private pendingTotal: number | undefined = undefined;
  private allFinishedInCurrentRun = false;
  private compacting = false;
  private compactionMs = 0;

  // Accumulated across startup attempts until initial readiness succeeds or
  // the user explicitly retries after a fatal failure.
  private readonly recordedIds = new Set<number>();
  private newDatabase = false;
  private totalDurationMs = 0;
  private slowestMigrationId: number | undefined = undefined;
  private slowestMigrationMs: number | undefined = undefined;

  /** Starts a fresh backend process attempt while keeping prior committed telemetry. */
  beginAttempt(): void {
    this.lineBuffers.stdout = "";
    this.lineBuffers.stderr = "";
    this.running = null;
    this.completedInCurrentRun = 0;
    this.pendingTotal = undefined;
    this.allFinishedInCurrentRun = false;
    this.compacting = false;
    this.compactionMs = 0;
  }

  /** Resets everything (used when the user clicks Try Again after a startup failure). */
  resetAll(): void {
    this.beginAttempt();
    this.recordedIds.clear();
    this.newDatabase = false;
    this.totalDurationMs = 0;
    this.slowestMigrationId = undefined;
    this.slowestMigrationMs = undefined;
  }

  /** Consumes a decoded text chunk from stdout or stderr and processes complete lines. */
  pushChunk(streamName: "stdout" | "stderr", text: string): boolean {
    if (text.length === 0) return false;
    const combined = this.lineBuffers[streamName] + text;
    const parts = combined.split(/\r?\n/);
    this.lineBuffers[streamName] = parts.pop() ?? "";
    let changed = false;
    for (const line of parts) {
      if (this.processLine(line)) {
        changed = true;
      }
    }
    return changed;
  }

  /** Flushes any trailing partial lines (for example right before reading final telemetry). */
  flush(): boolean {
    let changed = false;
    for (const streamName of ["stdout", "stderr"] as const) {
      const remaining = this.lineBuffers[streamName];
      if (remaining.length > 0) {
        this.lineBuffers[streamName] = "";
        if (this.processLine(remaining)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  private processLine(rawLine: string): boolean {
    const line = stripAnsiEscapes(rawLine);
    if (line.trim().length === 0) return false;

    const runningMatch = line.match(MIGRATION_RUNNING_PATTERN);
    if (
      runningMatch?.[1] !== undefined &&
      runningMatch[2] !== undefined &&
      runningMatch[3] !== undefined
    ) {
      const step = runningMatch[4] !== undefined ? Number(runningMatch[4]) : undefined;
      const pendingTotal = runningMatch[5] !== undefined ? Number(runningMatch[5]) : undefined;
      this.running = {
        id: Number(runningMatch[1]),
        name: runningMatch[2],
        total: Number(runningMatch[3]),
        ...(step !== undefined ? { step } : {}),
        ...(pendingTotal !== undefined ? { pendingTotal } : {}),
      };
      if (pendingTotal !== undefined) {
        this.pendingTotal = pendingTotal;
      }
      if (this.running.id === 1) this.newDatabase = true;
      this.allFinishedInCurrentRun = false;
      return true;
    }

    const finishedMatch = line.match(MIGRATION_FINISHED_PATTERN);
    if (
      finishedMatch?.[1] !== undefined &&
      finishedMatch[2] !== undefined &&
      finishedMatch[3] !== undefined
    ) {
      const id = Number(finishedMatch[1]);
      const name = finishedMatch[2];
      const alreadyApplied = finishedMatch[3].includes("(already applied)");
      const durationMs = parseMigrationDurationMillis(finishedMatch[3]) ?? 0;

      if (this.running !== null && this.running.id === id && this.running.name === name) {
        this.running = null;
      }
      if (!alreadyApplied) {
        this.completedInCurrentRun += 1;
        if (!this.recordedIds.has(id)) {
          this.recordedIds.add(id);
          this.totalDurationMs += durationMs;
          if (this.slowestMigrationMs === undefined || durationMs >= this.slowestMigrationMs) {
            this.slowestMigrationId = id;
            this.slowestMigrationMs = durationMs;
          }
        }
      }
      return true;
    }

    if (line.includes(DATABASE_COMPACTION_RUNNING_LOG_PREFIX)) {
      this.compacting = true;
      return true;
    }

    if (line.includes(DATABASE_COMPACTION_FINISHED_LOG_PREFIX)) {
      this.compacting = false;
      this.compactionMs = Number(line.match(COMPACTION_FINISHED_PATTERN)?.[1] ?? 0);
      return true;
    }

    if (line.includes(MIGRATIONS_COMPLETE_LOG_PREFIX)) {
      this.running = null;
      this.allFinishedInCurrentRun = true;
      return true;
    }

    return false;
  }

  snapshot(): StartupMigrationSnapshot {
    return {
      running: Option.fromNullishOr(this.running),
      completedInCurrentRun: this.completedInCurrentRun,
      ...(this.pendingTotal !== undefined ? { pendingTotal: this.pendingTotal } : {}),
      allFinishedInCurrentRun: this.allFinishedInCurrentRun,
      newDatabase: this.newDatabase,
      compacting: this.compacting,
      compactionMs: this.compactionMs,
      telemetry: {
        migrationsRun: this.recordedIds.size,
        migrationDurationMs: this.totalDurationMs,
        ...(this.slowestMigrationId !== undefined
          ? { slowestMigrationId: this.slowestMigrationId }
          : {}),
        ...(this.slowestMigrationMs !== undefined
          ? { slowestMigrationMs: this.slowestMigrationMs }
          : {}),
      },
    };
  }
}

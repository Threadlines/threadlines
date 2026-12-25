import * as Schema from "effect/Schema";

import { NonNegativeInt, PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  threadlinesHome: Schema.String,
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  /**
   * Non-secret identity for one desktop-spawned backend process. The server
   * echoes it in the `DESKTOP_LAUNCH_ID_HEADER` response header of the
   * public environment route so the desktop's readiness probe can tell its
   * own backend apart from an unrelated server answering on the same port.
   */
  desktopLaunchId: Schema.optional(TrimmedNonEmptyString),
  appVersion: Schema.optional(TrimmedNonEmptyString),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: PortSchema,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  /**
   * The desktop already read PATH and the other shell variables from the
   * user's login shell (or PowerShell) before starting this backend, which
   * inherits them. The server then skips its own blocking probe at startup.
   */
  shellEnvironmentPrepared: Schema.optional(Schema.Boolean),
  /**
   * The desktop holds the other end of this backend's stdin for as long as it
   * runs, so the backend stops when stdin ends: the desktop quit or crashed.
   * Here and not in the environment, which every agent and terminal the
   * backend starts inherits, and with it any server they start.
   */
  stopOnStdinEnd: Schema.optional(Schema.Boolean),
  /**
   * Loopback URL (`http://127.0.0.1:<port>`) and per-launch bearer secret for
   * this desktop instance's local computer-use and real-Chrome control bridge.
   * Passed exclusively to the local backend spawned by this desktop app.
   */
  desktopControlUrl: Schema.optional(TrimmedNonEmptyString),
  windowsAppInspection: Schema.optional(Schema.Boolean),
  windowsAppInteraction: Schema.optionalKey(Schema.Boolean),
  windowsAppLaunch: Schema.optionalKey(Schema.Boolean),
  windowsForegroundControl: Schema.optionalKey(Schema.Boolean),
  desktopControlToken: Schema.optional(TrimmedNonEmptyString),
  /** The Mac app's own program for reading folder sizes, which can tell shared APFS space apart. */
  storageMeasureHelperPath: Schema.optional(TrimmedNonEmptyString),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

export const DESKTOP_LAUNCH_ID_HEADER = "x-threadlines-desktop-launch-id";

/** Carries `DesktopStartupSteps` as JSON, next to the launch id. */
export const DESKTOP_STARTUP_STEPS_HEADER = "x-threadlines-startup-steps";

/** Where the server's start went, for the desktop app's start report. */
export const DesktopStartupSteps = Schema.Struct({
  /** From the process starting to the server's own code running. */
  loadMs: NonNegativeInt,
  /** Opening the database, migrations included. */
  databaseMs: NonNegativeInt,
  /** Reading the projects and chats that commands are checked against. */
  chatsMs: NonNegativeInt,
  /** Everything else before the first healthy answer. */
  servicesMs: NonNegativeInt,
  /**
   * Whether this build had no saved compiled code, as on the first start after
   * an update or once its cache is cleared. Absent when the server keeps none.
   */
  firstRunOfBuild: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether nothing had written the database since the computer started, so its
   * files were likely read from disk. Absent for a new database. Windows' Fast
   * Startup keeps its clock across a shutdown, so only a restart counts there.
   */
  firstRunSinceReboot: Schema.optionalKey(Schema.Boolean),
});
export type DesktopStartupSteps = typeof DesktopStartupSteps.Type;

/**
 * Prefixes of the per-migration log lines the server writes while the database
 * schema is being updated. The desktop reads them out of the backend's captured
 * output to tell a slow migration apart from a hung process and to render live
 * startup progress, so the server and the desktop share these constants instead
 * of matching on a literal that could drift on one side only.
 *
 * Full line shapes:
 * - `Running migration 126_DropRedundantIndexes (126 of 127) [step 1 of 2]`
 * - `Finished migration 126_DropRedundantIndexes in 6s 474ms (6474ms, CPU 841ms)`
 * - `Migrations ran successfully` / `Migrations ran successfully in 6s 478ms`
 */
export const MIGRATION_RUNNING_LOG_PREFIX = "Running migration ";
export const MIGRATION_FINISHED_LOG_PREFIX = "Finished migration ";
export const MIGRATIONS_COMPLETE_LOG_PREFIX = "Migrations ran successfully";

/**
 * Prefixes of the two lines the server writes around compacting the database,
 * before it opens it (`pictures/compactAtStart.ts` in the server). The desktop
 * waits as long as it takes between them. The finish line comes whether or not
 * the compaction worked, because the start goes on either way.
 *
 * Full line shapes:
 * - `Compacting the database before opening it`
 * - `Finished compacting the database in 2m 51s (171000ms)`
 * - `Finished compacting the database in 40ms (40ms), which failed: The disk needs 3.2 GB more free space.`
 */
export const DATABASE_COMPACTION_RUNNING_LOG_PREFIX = "Compacting the database ";
export const DATABASE_COMPACTION_FINISHED_LOG_PREFIX = "Finished compacting the database in ";

/**
 * Exit code of a server that stopped because its database was made by another
 * app (its migration history names other steps), so it left the file alone.
 * The desktop reads the code rather than the error text, which a long trace can
 * push out of the captured output, to set such a copy aside and start fresh.
 */
export const FOREIGN_DATABASE_EXIT_CODE = 78;

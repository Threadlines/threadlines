// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the agent's own session log.
/**
 * Reads the error that ended an Antigravity turn from the agent's own session
 * log. THIS READS A PRIVATE FORMAT: Google documents none of it, and a CLI
 * update can change it without notice. With `AntigravityChildRecords` (its
 * subagents' records) it is where Threadlines reads the CLI's session files,
 * and only for what ACP gives no word of.
 *
 * `agy acp` reports an upstream failure (a 5xx, an exhausted quota, a history
 * the model refuses) as a chat message and a normal `end_turn`. The CLI keeps
 * each conversation in `<profile>/antigravity-acp/conversations/<id>.db`, an
 * SQLite file whose `steps` table holds one row per step: `step_type` 17 is
 * an error (its payload starts with the API's error text), 15 a model reply.
 * The read looks only at steps the current turn added, opens the file
 * read-only, and refuses a path that is a link or anything but a plain file
 * inside the profile Threadlines made.
 *
 * What this can't rule out, and accepts: SQLite opens the database by its
 * path, on its own, so a folder swapped and swapped back within that one
 * open isn't seen (the file is held open meanwhile and checked again after,
 * which catches a swap that stays). Folder listings (`AntigravityChildRecords`)
 * read names by path the same way; every file named is then opened through
 * `openAntigravityProfileFile`, so a swapped listing yields only names. Both
 * need write access to the agent's own profile and a swap timed inside one
 * open. The worst result is one wrong failure reading: a turn failed with
 * words read from another SQLite file.
 *
 * Layout as of `agy` 1.5.14, matching T3 Code's reader
 * (apps/server/src/provider/acp/AntigravityTurnOutcome.ts).
 *
 * @module provider/antigravity/AntigravitySessionLog
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import {
  closeDatabase,
  prepareStatement,
  timeDatabaseCall,
} from "../../observability/databaseCallTime.ts";
import { measurePathBytes } from "../../storage/measurePathBytes.ts";

import * as Effect from "effect/Effect";

import { openRegularFile } from "./AntigravityFileReads.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./AntigravityRelease.ts";

/** CORTEX_STEP_TYPE_ERROR_MESSAGE. */
const ERROR_STEP_TYPE = 17;
/** CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within the turn. */
const MODEL_REPLY_STEP_TYPE = 15;
/** The error text leads the payload; a stack trace follows it. */
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
/** A conversation id as the CLI names its files: nothing that walks a path. */
const SESSION_ID = /^[\w-]{1,128}$/u;
const utf8Decoder = new TextDecoder();
/** Async retry delays (ms) when SQLite reports BUSY/LOCKED, ~100ms total without blocking the event loop. */
const SQLITE_BUSY_RETRY_DELAYS_MS = [5, 10, 15, 20, 25, 25] as const;

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as {
    readonly errcode?: unknown;
    readonly errstr?: unknown;
    readonly message?: unknown;
  };
  if (record.errcode === 5 || record.errcode === 6) return true;
  if (typeof record.errstr === "string") {
    const lower = record.errstr.toLowerCase();
    if (lower.includes("locked") || lower.includes("busy")) return true;
  }
  if (typeof record.message === "string") {
    const lower = record.message.toLowerCase();
    if (
      lower.includes("database is locked") ||
      lower.includes("database table is locked") ||
      lower.includes("sqlite_busy") ||
      lower.includes("sqlite_locked")
    ) {
      return true;
    }
  }
  return false;
}

/** How a turn's steps ended, as far as the log says. */
export interface AntigravityTurnSteps {
  /** The error text when the turn's last step is an error. */
  readonly errorText: string | undefined;
  /** The model answered at least once in the turn. */
  readonly reachedModel: boolean;
}

/**
 * An entry of the CLI's own data in the profile (`antigravity-acp/...`), when
 * every step of its path exists with the expected type and none is a link,
 * with its size. Otherwise `missing` (nothing there) or `refused` (a link,
 * or not the expected type): a reader must not take a refused entry for an
 * empty one. A link could point at another session's records, or out of
 * the profile. Shared by every reader of the CLI's private files (this one
 * and `AntigravityChildRecords`).
 */
export async function antigravityProfileEntry(
  profileDir: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly size: number } | "missing" | "refused"> {
  return profileEntry(profileDir, segments, kind);
}

/** The entry, or whether it is missing or not what the layout says (a link, another type). */
async function profileEntry(
  profileDir: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly size: number } | "missing" | "refused"> {
  const root = await NodeFSP.realpath(profileDir).catch(() => undefined);
  if (root === undefined) return "missing";
  let current = root;
  let size = 0;
  const path = [ANTIGRAVITY_APP_DATA_DIR, ...segments];
  for (const [index, segment] of path.entries()) {
    current = NodePath.join(current, segment);
    const info = await NodeFSP.lstat(current).catch(() => undefined);
    const last = index === path.length - 1;
    if (info === undefined) return "missing";
    if (info.isSymbolicLink()) return "refused";
    if (last && kind === "file" ? !info.isFile() : !info.isDirectory()) return "refused";
    size = info.size;
  }
  return { path: current, size };
}

/** A file of the CLI's, open, and proven to be the one at its place in the profile. */
export interface AntigravityProfileFile {
  readonly path: string;
  readonly handle: NodeFSP.FileHandle;
  readonly size: number;
  /** Whether the file at `path` is still the one this holds (nothing swapped since). */
  readonly stillHeld: () => Promise<boolean>;
}

/**
 * Opens a file of the CLI's data in the profile (`antigravity-acp/...`). The
 * path is checked step by step first (no links, the expected types), then
 * opened without following a link or blocking, and then checked again from
 * the handle: the path must still resolve to itself inside the profile, and
 * the file held must be the one at that path now. A directory on the way
 * that was swapped for a link between the check and the open would
 * otherwise hand over a file from anywhere. `missing` when there is no such
 * file; `refused` for anything else that isn't it. Close the handle.
 */
export async function openAntigravityProfileFile(
  profileDir: string,
  segments: ReadonlyArray<string>,
  /** Runs between the path check and the open: tests swap a folder here. */
  beforeOpen?: () => Promise<void>,
): Promise<AntigravityProfileFile | "missing" | "refused"> {
  const entry = await profileEntry(profileDir, segments, "file");
  if (typeof entry === "string") return entry;
  await beforeOpen?.();
  const opened = await openRegularFile(entry.path, { followLink: false });
  if (opened === undefined) return "refused";
  const held = await opened.handle.stat().catch(() => undefined);
  const stillHeld = async () => {
    const [real, now] = await Promise.all([
      NodeFSP.realpath(entry.path).catch(() => undefined),
      NodeFSP.lstat(entry.path).catch(() => undefined),
    ]);
    // `entry.path` is built on the profile's real path, so resolving to
    // itself means it is inside the profile with no link anywhere on it.
    return (
      held !== undefined &&
      real === entry.path &&
      now !== undefined &&
      now.dev === held.dev &&
      now.ino === held.ino
    );
  };
  if (!(await stillHeld())) {
    await opened.handle.close();
    return "refused";
  }
  return { path: entry.path, handle: opened.handle, size: opened.size, stillHeld };
}

const openLog = timeDatabaseCall(
  "sqlite.open",
  (file: string) => new DatabaseSync(file, { readOnly: true }),
);
const setBusyTimeout = timeDatabaseCall("sqlite.exec", (db: DatabaseSync) =>
  db.exec("PRAGMA busy_timeout = 0"),
);
const getRow = timeDatabaseCall("sqlite.get", (statement: StatementSync) => statement.get());
const getStep = timeDatabaseCall(
  "sqlite.get",
  (statement: StatementSync, first: number, second: number) => statement.get(first, second),
);

function readLogOnce<A>(file: string, read: (database: DatabaseSync) => A): A | undefined {
  const database = openLog(file);
  try {
    setBusyTimeout(database);
    const hasSteps =
      getRow(
        prepareStatement(
          database,
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'",
        ),
      ) !== undefined;
    return hasSteps ? read(database) : undefined;
  } finally {
    closeDatabase(database);
  }
}

async function readLogAsync<A>(
  file: string,
  read: (database: DatabaseSync) => A,
): Promise<A | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readLogOnce(file, read);
    } catch (error) {
      const delayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isSqliteBusyError(error)) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }
}

interface CachedLogPosition {
  readonly signature: string;
  readonly index: number;
}

const MAX_LOG_POSITION_CACHE = 32;
const logPositionCache = new Map<string, CachedLogPosition>();

const statToken = async (filePath: string): Promise<string> => {
  try {
    const stat = await NodeFSP.stat(filePath);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "missing";
  }
};

const sessionLogSignature = async (dbPath: string): Promise<string> => {
  const [db, wal, journal] = await Promise.all([
    statToken(dbPath),
    statToken(`${dbPath}-wal`),
    statToken(`${dbPath}-journal`),
  ]);
  return `${db}|${wal}|${journal}`;
};

const setCachedLogPosition = (key: string, value: CachedLogPosition) => {
  if (logPositionCache.has(key)) {
    logPositionCache.delete(key);
  } else if (logPositionCache.size >= MAX_LOG_POSITION_CACHE) {
    const oldest = logPositionCache.keys().next().value;
    if (oldest !== undefined) logPositionCache.delete(oldest);
  }
  logPositionCache.set(key, value);
};

/**
 * Where the session's log stands before a prompt goes out: the index of its
 * last step (-1 for a log not written yet), or `undefined` when it can't be
 * read and the turn's end can't be told from it.
 */
export const antigravityLogPosition = (profileDir: string, sessionId: string) =>
  Effect.tryPromise(async () => {
    if (!SESSION_ID.test(sessionId)) return undefined;
    const file = await openAntigravityProfileFile(profileDir, ["conversations", `${sessionId}.db`]);
    if (file === "missing") return -1;
    if (file === "refused") return undefined;
    const cacheKey = `${profileDir}\u0000${sessionId}`;
    try {
      const signature = await sessionLogSignature(file.path);
      const cached = logPositionCache.get(cacheKey);
      if (cached !== undefined && cached.signature === signature && (await file.stillHeld())) {
        return cached.index;
      }
      const value = await readLogAsync(file.path, (database) => {
        const raw = getRow(prepareStatement(database, "SELECT max(idx) AS idx FROM steps"))?.idx;
        return typeof raw === "number" ? raw : -1;
      });
      if (!(await file.stillHeld())) return undefined;
      const index = value ?? -1;
      const postSignature = await sessionLogSignature(file.path);
      if (postSignature === signature) {
        setCachedLogPosition(cacheKey, { signature, index });
      }
      return index;
    } finally {
      await file.handle.close();
    }
  }).pipe(Effect.orElseSucceed(() => undefined));

/** How the steps after `afterIndex` ended; `undefined` when the log can't be read. */
export const antigravityTurnSteps = (profileDir: string, sessionId: string, afterIndex: number) =>
  Effect.tryPromise(async (): Promise<AntigravityTurnSteps | undefined> => {
    if (!SESSION_ID.test(sessionId)) return undefined;
    const file = await openAntigravityProfileFile(profileDir, ["conversations", `${sessionId}.db`]);
    if (typeof file === "string") return undefined;
    const cacheKey = `${profileDir}\u0000${sessionId}`;
    try {
      const preSignature = await sessionLogSignature(file.path);
      const result = await readLogAsync(file.path, (database) => {
        const maxRow = getRow(prepareStatement(database, "SELECT max(idx) AS idx FROM steps"))?.idx;
        const maxIdx = typeof maxRow === "number" ? maxRow : -1;
        const last = getStep(
          prepareStatement(
            database,
            `SELECT step_type AS type, substr(step_payload, 1, ?) AS payload
             FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
          ),
          MAX_ERROR_PAYLOAD_BYTES,
          afterIndex,
        );
        if (typeof last?.type !== "number") {
          return { steps: { errorText: undefined, reachedModel: false }, maxIdx };
        }
        const reachedModel =
          getStep(
            prepareStatement(
              database,
              "SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1",
            ),
            afterIndex,
            MODEL_REPLY_STEP_TYPE,
          ) !== undefined;
        const payload = last.payload;
        const errorText =
          last.type === ERROR_STEP_TYPE
            ? payload instanceof Uint8Array
              ? utf8Decoder.decode(payload)
              : typeof payload === "string"
                ? payload
                : ""
            : undefined;
        return { steps: { errorText, reachedModel }, maxIdx };
      });
      if (!(await file.stillHeld())) return undefined;
      if (result !== undefined) {
        const postSignature = await sessionLogSignature(file.path);
        if (postSignature === preSignature) {
          setCachedLogPosition(cacheKey, { signature: postSignature, index: result.maxIdx });
        }
      }
      return result?.steps;
    } finally {
      await file.handle.close();
    }
  }).pipe(Effect.orElseSucceed(() => undefined));

function antigravitySessionFileSegments(sessionId: string): ReadonlyArray<ReadonlyArray<string>> {
  return [
    ["conversations", `${sessionId}.db`],
    ["conversations", `${sessionId}.db-wal`],
    ["conversations", `${sessionId}.db-shm`],
    ["conversations", `${sessionId}.db-journal`],
    ["annotations", `${sessionId}.pbtxt`],
  ];
}

/**
 * Removes the CLI's on-disk files for one throwaway session (model discovery,
 * sign-in verification, text generation) once its process has exited. Every
 * path is verified inside the profile with no symlinks via
 * `antigravityProfileEntry`.
 */
export const removeAntigravitySessionFiles = (profileDir: string, sessionId: string) =>
  Effect.promise(async () => {
    if (!SESSION_ID.test(sessionId)) return;
    for (const segments of antigravitySessionFileSegments(sessionId)) {
      const entry = await antigravityProfileEntry(profileDir, segments, "file");
      if (typeof entry !== "string") {
        await NodeFSP.rm(entry.path, { force: true }).catch(() => undefined);
      }
    }
    const brainEntry = await antigravityProfileEntry(profileDir, ["brain", sessionId], "directory");
    if (typeof brainEntry !== "string") {
      await NodeFSP.rm(brainEntry.path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

const MAX_DELETE_TREE_NODES = 128;
const MAX_DELETE_TREE_DEPTH = 4;
const MAX_SUBAGENT_META_BYTES = 128 * 1024;
const MAX_INBOX_FILES_TO_CHECK = 256;

async function readSmallProfileJson(
  profileDir: string,
  segments: ReadonlyArray<string>,
): Promise<unknown> {
  const file = await openAntigravityProfileFile(profileDir, segments);
  if (typeof file === "string") return undefined;
  try {
    if (file.size > MAX_SUBAGENT_META_BYTES) return undefined;
    const buffer = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < file.size) {
      const { bytesRead } = await file.handle.read(buffer, offset, file.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (!(await file.stillHeld())) return undefined;
    return JSON.parse(buffer.subarray(0, offset).toString("utf8")) as unknown;
  } catch {
    return undefined;
  } finally {
    await file.handle.close();
  }
}

/**
 * Confirms `childId` actually belongs to `parentId`: its inbox under
 * `brain/<childId>/.system_generated/messages/` holds a JSON message whose
 * `sender` equals `parentId`. Without that proof, we never delete `childId`.
 */
async function childInboxReferencesParent(
  profileDir: string,
  parentId: string,
  childId: string,
): Promise<boolean> {
  const inboxEntry = await antigravityProfileEntry(
    profileDir,
    ["brain", childId, ".system_generated", "messages"],
    "directory",
  );
  if (typeof inboxEntry === "string") return false;
  const dir = await NodeFSP.opendir(inboxEntry.path).catch(() => undefined);
  if (!dir) return false;
  const names: Array<string> = [];
  try {
    for await (const entry of dir) {
      if (names.length >= MAX_INBOX_FILES_TO_CHECK) break;
      if (entry.name.endsWith(".json") && entry.name !== "read.json") {
        names.push(entry.name);
      }
    }
  } catch {
    return false;
  }
  for (const name of names) {
    const record = await readSmallProfileJson(profileDir, [
      "brain",
      childId,
      ".system_generated",
      "messages",
      name,
    ]);
    if (
      typeof record === "object" &&
      record !== null &&
      !Array.isArray(record) &&
      (record as { sender?: unknown }).sender === parentId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Finds verified direct child subagent conversation IDs of `parentId`: each
 * child's record under `brain/<parentId>/.system_generated/subagents/<child>.json`
 * must match its filename (`conversationId === child`) and the child's own
 * inbox must carry a message from `parentId`. Ambiguous or unreadable records
 * are skipped rather than risked.
 */
async function verifiedChildConversationIds(
  profileDir: string,
  parentId: string,
): Promise<ReadonlyArray<string>> {
  const verified = new Set<string>();
  const subagentsDir = await antigravityProfileEntry(
    profileDir,
    ["brain", parentId, ".system_generated", "subagents"],
    "directory",
  );
  if (typeof subagentsDir !== "string") {
    const dir = await NodeFSP.opendir(subagentsDir.path).catch(() => undefined);
    const files: Array<string> = [];
    if (dir !== undefined) {
      try {
        for await (const entry of dir) {
          if (files.length >= MAX_DELETE_TREE_NODES) break;
          if (entry.name.endsWith(".json")) files.push(entry.name);
        }
      } catch {
        // Leave partial listing empty if directory iteration fails.
        files.length = 0;
      }
    }
    for (const fileName of files) {
      const stem = fileName.slice(0, -".json".length);
      if (!SESSION_ID.test(stem) || stem === parentId) continue;
      const meta = await readSmallProfileJson(profileDir, [
        "brain",
        parentId,
        ".system_generated",
        "subagents",
        fileName,
      ]);
      if (
        typeof meta !== "object" ||
        meta === null ||
        Array.isArray(meta) ||
        (meta as { conversationId?: unknown }).conversationId !== stem
      ) {
        continue;
      }
      if (await childInboxReferencesParent(profileDir, parentId, stem)) {
        verified.add(stem);
      }
    }
  }
  // Native swarm workers live in `swarm/members.json` alongside `subagents/`.
  // Require the roster to confirm `parentId` is the coordinator AND child-side
  // inbox proof that the worker belongs to `parentId`, so a spoofed parent-side
  // record can never cause deletion of an unrelated conversation.
  const swarmRoster = await readSmallProfileJson(profileDir, [
    "brain",
    parentId,
    ".system_generated",
    "swarm",
    "members.json",
  ]);
  if (
    typeof swarmRoster === "object" &&
    swarmRoster !== null &&
    !Array.isArray(swarmRoster) &&
    typeof (swarmRoster as { members?: unknown }).members === "object" &&
    (swarmRoster as { members?: unknown }).members !== null &&
    !Array.isArray((swarmRoster as { members?: unknown }).members)
  ) {
    const members = Object.values(
      (swarmRoster as { members: Record<string, unknown> }).members,
    ).filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    );
    const parentOwnsSwarm = members.some(
      (entry) => entry.conversation_id === parentId && entry.role === "coordinator",
    );
    if (parentOwnsSwarm) {
      for (const entry of members) {
        const memberId = typeof entry.conversation_id === "string" ? entry.conversation_id : "";
        if (
          !SESSION_ID.test(memberId) ||
          memberId === parentId ||
          verified.has(memberId) ||
          verified.size >= MAX_DELETE_TREE_NODES
        ) {
          continue;
        }
        if (await childInboxReferencesParent(profileDir, parentId, memberId)) {
          verified.add(memberId);
        }
      }
    }
  }
  return [...verified];
}

async function collectAntigravityConversationTree(
  profileDir: string,
  sessionId: string,
  protectedSessionIds?: ReadonlySet<string>,
): Promise<ReadonlyArray<string>> {
  if (!SESSION_ID.test(sessionId)) return [];
  if (protectedSessionIds?.has(sessionId)) return [];
  const collected: Array<string> = [];
  const seen = new Set<string>([sessionId]);
  const queue: Array<{ readonly id: string; readonly depth: number }> = [
    { id: sessionId, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    collected.push(current.id);
    if (current.depth >= MAX_DELETE_TREE_DEPTH || seen.size >= MAX_DELETE_TREE_NODES) continue;
    const children = await verifiedChildConversationIds(profileDir, current.id).catch(() => []);
    for (const childId of children) {
      if (seen.size >= MAX_DELETE_TREE_NODES) break;
      if (seen.has(childId) || protectedSessionIds?.has(childId)) continue;
      seen.add(childId);
      queue.push({ id: childId, depth: current.depth + 1 });
    }
  }
  return collected;
}

/**
 * Measures the on-disk paths and logical byte sizes that
 * `removeAntigravityConversationTree` would delete for `sessionId`.
 */
export const measureAntigravityConversationTree = (
  profileDir: string,
  sessionId: string,
  protectedSessionIds?: ReadonlySet<string>,
) =>
  Effect.promise(
    async (): Promise<ReadonlyArray<{ readonly path: string; readonly bytes: number }>> => {
      const ids = await collectAntigravityConversationTree(
        profileDir,
        sessionId,
        protectedSessionIds,
      );
      const results: Array<{ readonly path: string; readonly bytes: number }> = [];
      for (const id of ids) {
        for (const segments of antigravitySessionFileSegments(id)) {
          const entry = await antigravityProfileEntry(profileDir, segments, "file");
          if (typeof entry !== "string") {
            const measured = await measurePathBytes(entry.path);
            if (measured.exists) {
              results.push({ path: entry.path, bytes: measured.bytes });
            }
          }
        }
        const brainEntry = await antigravityProfileEntry(profileDir, ["brain", id], "directory");
        if (typeof brainEntry !== "string") {
          const measured = await measurePathBytes(brainEntry.path);
          if (measured.exists) {
            results.push({ path: brainEntry.path, bytes: measured.bytes });
          }
        }
      }
      return results;
    },
  );

/**
 * Removes an Antigravity conversation and any verified descendant subagent
 * conversations owned by it inside `profileDir`. Skips `sessionId` or any
 * descendant present in `protectedSessionIds` (e.g. still bound to another
 * live thread).
 */
export const removeAntigravityConversationTree = (
  profileDir: string,
  sessionId: string,
  protectedSessionIds?: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const toDelete = yield* Effect.promise(() =>
      collectAntigravityConversationTree(profileDir, sessionId, protectedSessionIds),
    );
    // Delete children before parents so a partial failure keeps parent links intact for inspection.
    for (const id of toDelete.toReversed()) {
      yield* removeAntigravitySessionFiles(profileDir, id);
    }
  });

// @effect-diagnostics nodeBuiltinImport:off - materializes content-hashed ESM worker outside app.asar
/**
 * Self-contained ESM worker script executed by Threadlines' managed Node.js
 * process to host `@cursor/sdk` for one provider instance.
 *
 * Materialized to `<stateDir>/tools/cursor-sdk/workers/worker-<hash>.mjs` so
 * the external managed Node binary can load it cleanly in dev, CLI, and
 * packaged Electron `.asar` builds alike.
 *
 * @module provider/cursorSdk/CursorSdkWorkerSource
 */
import { createHash, randomBytes } from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { cursorSdkWorkersDir } from "./CursorSdkPaths.ts";
import { MINIMUM_CURSOR_TOOL_APPROVAL_VERSION } from "./CursorSdkRuntime.ts";

/** Startup configuration env var; read once and deleted from `process.env` at boot. */
export const CURSOR_SDK_WORKER_CONFIG_ENV = "THREADLINES_CURSOR_SDK_CONFIG_JSON";

export interface CursorSdkWorkerBootConfig {
  readonly sdkEntryPath: string;
  readonly sdkVersion: string;
  readonly authFilePath: string;
  readonly sessionsDir: string;
  readonly compileCacheDir: string;
  readonly apiEndpoint: string;
  readonly teamId?: number;
  readonly isDefaultInstance: boolean;
  readonly instanceEnvApiKey?: string;
}

export const CURSOR_SDK_WORKER_SOURCE = `// Threadlines Cursor SDK worker (managed Node ESM)
import { AsyncLocalStorage } from "node:async_hooks";
import NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { pathToFileURL } from "node:url";

// Capture real stdout before importing @cursor/sdk so internal SDK logs never corrupt NDJSON frames.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const writeStderr = (chunk) => {
  try {
    process.stderr.write(typeof chunk === "string" || Buffer.isBuffer(chunk) ? chunk : String(chunk));
  } catch {
    // Ignore stderr errors during shutdown.
  }
};

process.stdout.write = (chunk, encoding, cb) => {
  writeStderr(chunk);
  if (typeof encoding === "function") encoding();
  else if (typeof cb === "function") cb();
  return true;
};

const forwardConsole = (...args) => {
  writeStderr(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\\n");
};
console.log = forwardConsole;
console.info = forwardConsole;
console.debug = forwardConsole;
console.warn = forwardConsole;

const emitFrame = (frame) => {
  if (process.stdout.destroyed) return;
  try {
    rawStdoutWrite(JSON.stringify(frame) + "\\n");
  } catch {
    // Ignore broken pipe during exit.
  }
};

const emitEvent = (event) => emitFrame({ type: "event", event });

const rawConfig = process.env[${JSON.stringify(CURSOR_SDK_WORKER_CONFIG_ENV)}];
delete process.env[${JSON.stringify(CURSOR_SDK_WORKER_CONFIG_ENV)}];
if (!rawConfig) {
  writeStderr("Missing worker config env\\n");
  process.exit(1);
}
const bootConfig = JSON.parse(rawConfig);

// Only the default instance can use an inherited inline API key.
const inheritedProcessApiKey = bootConfig.isDefaultInstance
  ? (process.env.GROK_BUILD_API_KEY?.trim() || process.env.CURSOR_API_KEY?.trim() || undefined)
  : undefined;

// Remove credentials before loading the SDK so its child shells cannot inherit them.
delete process.env.CURSOR_API_KEY;
delete process.env.CURSOR_API_KEY_FILE;
delete process.env.CURSOR_SERVICE_ACCOUNT_KEY;
delete process.env.GROK_BUILD_API_KEY;
if (bootConfig.apiEndpoint) {
  process.env.CURSOR_BACKEND_URL = bootConfig.apiEndpoint;
}

const DEFAULT_BACKEND_URL = "https://api2.cursor.sh";
const normalizeBackendUrl = (url) => {
  let out = (typeof url === "string" && url.trim().length > 0 ? url.trim() : DEFAULT_BACKEND_URL).toLowerCase();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
};
const configuredBackendUrl = normalizeBackendUrl(bootConfig.apiEndpoint);

// Programmatic V8 compile cache (never sets NODE_COMPILE_CACHE so agent shells never inherit it).
if (bootConfig.compileCacheDir && typeof NodeModule.enableCompileCache === "function") {
  try {
    await NodeFS.mkdir(bootConfig.compileCacheDir, { recursive: true });
    NodeModule.enableCompileCache(bootConfig.compileCacheDir);
  } catch {
    // Best-effort optimization only.
  }
}

// Guard known non-fatal async SDK errors so one aborted run cannot crash sibling sessions.
const isBenignSdkRejection = (reason) => {
  if (!reason || typeof reason !== "object") return false;
  const name = typeof reason.name === "string" ? reason.name : "";
  const message = typeof reason.message === "string" ? reason.message : "";
  const stack = typeof reason.stack === "string" ? reason.stack : "";
  const code = typeof reason.code === "string" ? reason.code : "";
  if (
    message.includes("dump_zsh_state") ||
    message.includes("dump_bash_state") ||
    message.includes("__CURSOR_SANDBOX_ENV_RESTORE")
  ) {
    return true;
  }
  if (
    name === "WriteIterableClosedError" ||
    code === "ERR_STREAM_WRITE_AFTER_END" ||
    message.includes("ERR_STREAM_WRITE_AFTER_END") ||
    message.includes("write after end")
  ) {
    return true;
  }
  if (name === "AbortError" && (stack.includes("onStall") || message.toLowerCase().includes("stall"))) {
    return true;
  }
  return false;
};

process.on("unhandledRejection", (reason) => {
  if (isBenignSdkRejection(reason)) {
    writeStderr("[cursor-sdk-worker] ignored non-fatal SDK rejection: " + (reason?.message ?? String(reason)) + "\\n");
    return;
  }
  writeStderr("[cursor-sdk-worker] unhandled rejection: " + (reason?.stack ?? String(reason)) + "\\n");
});

const serializeRateLimit = (raw) => {
  if (!raw || typeof raw !== "object") return undefined;
  const out = {};
  if (typeof raw.limit === "number" && Number.isSafeInteger(raw.limit) && raw.limit >= 0) {
    out.limit = raw.limit;
  }
  if (typeof raw.remaining === "number" && Number.isSafeInteger(raw.remaining) && raw.remaining >= 0) {
    out.remaining = raw.remaining;
  }
  if (typeof raw.reset === "number" && Number.isSafeInteger(raw.reset) && raw.reset >= 0) {
    out.reset = raw.reset;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

const serializeError = (err) => {
  if (err && typeof err === "object") {
    const rateLimit = serializeRateLimit(err.rateLimit);
    return {
      name: typeof err.name === "string" ? err.name : "Error",
      message: typeof err.message === "string" ? err.message : String(err),
      ...(typeof err.code === "string" ? { code: err.code } : {}),
      ...(typeof err.status === "number" ? { status: err.status } : {}),
      ...(typeof err.isRetryable === "boolean" ? { isRetryable: err.isRetryable } : {}),
      ...(typeof err.requestId === "string" ? { requestId: err.requestId } : {}),
      ...(typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0
        ? { retryAfterMs: err.retryAfterMs }
        : {}),
      ...(rateLimit ? { rateLimit } : {}),
    };
  }
  return { name: "Error", message: String(err) };
};

const COARSE_ERROR_CODES = new Set([
  "unknown",
  "rate_limit",
  "rate_limited",
  "network",
  "internal",
  "error",
  "auth",
]);

const isEmptyOrUnknownCode = (code) => {
  if (typeof code !== "string") return true;
  const trimmed = code.trim().toLowerCase();
  return trimmed.length === 0 || trimmed === "unknown";
};

const isCoarseErrorCode = (code) => {
  if (typeof code !== "string") return true;
  const trimmed = code.trim().toLowerCase();
  return trimmed.length === 0 || COARSE_ERROR_CODES.has(trimmed);
};

const mergeSerializedErrors = (resultError, streamError) => {
  if (!resultError && !streamError) return undefined;
  if (!resultError) return serializeError(streamError);
  if (!streamError) return serializeError(resultError);
  const fromStream = serializeError(streamError);
  const fromResult = serializeError(resultError);
  const preferredCode =
    !isCoarseErrorCode(fromResult.code)
      ? fromResult.code
      : !isCoarseErrorCode(fromStream.code)
        ? fromStream.code
        : !isEmptyOrUnknownCode(fromResult.code)
          ? fromResult.code
          : fromStream.code !== undefined
            ? fromStream.code
            : fromResult.code;
  const mergedRateLimit =
    fromStream.rateLimit || fromResult.rateLimit
      ? {
          ...(fromStream.rateLimit ?? {}),
          ...(fromResult.rateLimit ?? {}),
        }
      : undefined;
  return {
    ...fromStream,
    ...fromResult,
    name:
      fromResult.name !== "Error" && fromResult.name !== "RunError"
        ? fromResult.name
        : fromStream.name,
    message: fromResult.message || fromStream.message,
    ...(preferredCode !== undefined ? { code: preferredCode } : {}),
    ...(fromResult.status !== undefined ? { status: fromResult.status } : fromStream.status !== undefined ? { status: fromStream.status } : {}),
    ...(fromResult.isRetryable !== undefined ? { isRetryable: fromResult.isRetryable } : fromStream.isRetryable !== undefined ? { isRetryable: fromStream.isRetryable } : {}),
    ...(fromResult.requestId !== undefined ? { requestId: fromResult.requestId } : fromStream.requestId !== undefined ? { requestId: fromStream.requestId } : {}),
    ...(fromResult.retryAfterMs !== undefined ? { retryAfterMs: fromResult.retryAfterMs } : fromStream.retryAfterMs !== undefined ? { retryAfterMs: fromStream.retryAfterMs } : {}),
    ...(mergedRateLimit ? { rateLimit: mergedRateLimit } : {}),
  };
};

// Commands an agent leaves running in the background (a dev server) outlive its turn, and the SDK
// has no API to list or stop one. It does write a record of each, with its pid, in a folder it
// shares with other chats and the Cursor app. So note here which chat started each process: a
// record naming one of a chat's live processes is that chat's background command.
const chatContext = new AsyncLocalStorage();
const spawnProcess = NodeChildProcess.spawn;
const processRunning = (child) => child.exitCode === null && child.signalCode === null;
NodeChildProcess.spawn = function (...spawnArgs) {
  const child = spawnProcess.apply(this, spawnArgs);
  const state = chatContext.getStore();
  const options = Array.isArray(spawnArgs[1]) ? spawnArgs[2] : spawnArgs[1];
  // Off Windows the SDK gives every command a process group of its own.
  const ownGroup = process.platform !== "win32" && options?.detached === true;
  if (state && child.pid !== undefined && (ownGroup || process.platform === "win32")) {
    const entry = { child, ownGroup, startedAt: Date.now(), taskId: null, stopRequested: false };
    state.processes.set(child.pid, entry);
    child.once("exit", () => {
      state.processes.delete(child.pid);
      if (entry.taskId !== null) {
        emitEvent({
          type: "background.ended",
          sessionKey: state.sessionKey,
          taskId: entry.taskId,
          status:
            entry.stopRequested || child.signalCode !== null
              ? "stopped"
              : child.exitCode === 0 ? "completed" : "failed",
        });
      }
    });
  }
  return child;
};
NodeModule.syncBuiltinESMExports();

const commandRecordsDir = (cwd) => NodePath.join(
  process.env.CURSOR_DATA_DIR?.trim() || NodePath.join(NodeOS.homedir(), ".cursor"),
  "projects",
  cwd.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, ""),
  "terminals",
);

const readStart = async (path, bytes) => {
  const handle = await NodeFS.open(path, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
};

// The folder keeps every past record, so each one's pid is read once.
const commandRecordPids = new Map();
const readCommandRecordPid = async (path) => {
  const known = commandRecordPids.get(path);
  if (known !== undefined) return known;
  const pid = Number(/^---\\r?\\npid: (\\d+)\\r?\\n/.exec(await readStart(path, 64))?.[1]);
  if (!Number.isSafeInteger(pid)) return undefined;
  commandRecordPids.set(path, pid);
  return pid;
};

const readCommandRecord = async (path) => {
  const fields = {};
  for (const line of (await readStart(path, 64 * 1024)).split(/\\r?\\n/).slice(1)) {
    const field = /^(command|title|status|started_at): (.*)$/.exec(line);
    if (!field) {
      if (line === "---") break;
      continue;
    }
    const value = field[2].trim();
    try {
      fields[field[1]] = value.startsWith('"') ? JSON.parse(value) : value;
    } catch {
      fields[field[1]] = value.replace(/^"|"$/g, "");
    }
  }
  return fields;
};

const READ_RECORDS_AT_ONCE = 32;
const findBackgroundCommands = async (state) => {
  const unknown = () => [...state.processes.values()].some((entry) => entry.taskId === null);
  if (!unknown()) return;
  const dir = commandRecordsDir(state.cwd);
  const names = (await NodeFS.readdir(dir)).filter((name) => /^\\d+\\.txt$/.test(name));
  for (let index = 0; index < names.length && unknown(); index += READ_RECORDS_AT_ONCE) {
    await Promise.all(names.slice(index, index + READ_RECORDS_AT_ONCE).map(async (name) => {
      const path = NodePath.join(dir, name);
      const entry = state.processes.get(await readCommandRecordPid(path).catch(() => undefined));
      if (!entry || entry.taskId !== null) return;
      const record = await readCommandRecord(path).catch(() => ({}));
      // An old record can name a pid the system has since given to this chat.
      const sameStart = Date.parse(record.started_at) >= entry.startedAt - 5_000;
      if (!record.command || record.status !== "running" || !sameStart) return;
      if (entry.taskId !== null || !processRunning(entry.child)) return;
      entry.taskId = NodeCrypto.randomUUID();
      const call = [...state.shellCalls].reverse().find(([, command]) => command === record.command);
      if (call) state.shellCalls.delete(call[0]);
      emitEvent({
        type: "background.started",
        sessionKey: state.sessionKey,
        taskId: entry.taskId,
        command: record.command,
        ...(record.title ? { title: record.title } : {}),
        ...(call ? { toolCallId: call[0] } : {}),
      });
    }));
  }
};

/** Resolves once every command recorded so far is reported. Never rejects. */
const noticeBackgroundCommands = (state) => {
  state.commandScan = state.commandScan.then(() => findBackgroundCommands(state)).catch(() => {});
  return state.commandScan;
};

const noteToolUpdate = (state, update) => {
  const toolCall = update?.toolCall;
  if (update?.type === "tool-call-started" && toolCall?.type === "shell" && typeof toolCall.args?.command === "string") {
    state.shellCalls.set(update.callId, toolCall.args.command);
  }
  // A subagent's own steps arrive inside its task's updates.
  if (update?.type === "tool-call-completed" || update?.type === "tool-call-delta") {
    void noticeBackgroundCommands(state);
  }
};

const signalCommand = (entry, signal) => {
  const { child, ownGroup } = entry;
  try {
    if (process.platform === "win32") {
      spawnProcess("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true })
        .on("error", () => child.kill())
        .on("exit", (code) => { if (code !== 0) child.kill(); });
    } else if (ownGroup) {
      process.kill(-child.pid, signal);
    }
    return true;
  } catch {
    return false; // Nothing in the group is left.
  }
};

const STOP_COMMAND_GRACE_MS = 3_000;
const stopCommand = (entry) => {
  entry.stopRequested = true;
  signalCommand(entry, "SIGTERM");
  if (process.platform === "win32") return;
  // The shell can be gone before what it started. Once the group is empty its number is free again.
  const deadline = Date.now() + STOP_COMMAND_GRACE_MS;
  const watch = setInterval(() => {
    const left = signalCommand(entry, 0);
    if (left && Date.now() < deadline) return;
    clearInterval(watch);
    if (left) signalCommand(entry, "SIGKILL");
  }, 100);
};

// The SDK ends its agents' commands when the process exits, which a bare signal skips.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => process.exit(1));
}

const readUseHttp1FromCliConfig = async () => {
  try {
    const cliConfigPath = NodePath.join(NodeOS.homedir(), ".cursor", "cli-config.json");
    const text = await NodeFS.readFile(cliConfigPath, "utf8");
    const parsed = JSON.parse(text);
    return parsed?.network?.useHttp1ForAgent === true;
  } catch {
    return false;
  }
};

// Minimal in-memory LocalAgentStore so throwaway text generation never writes to disk.
const createEphemeralStore = () => {
  const agentMap = new Map();
  const runMap = new Map();
  const checkpointMap = new Map();
  return {
    persistRunEvents: false,
    agents: {
      get: async ({ agentId }) => agentMap.get(agentId) ?? null,
      create: async ({ agent }) => { agentMap.set(agent.agentId, agent); return agent; },
      update: async ({ agent }) => { agentMap.set(agent.agentId, agent); return agent; },
      delete: async ({ filter }) => {
        const ids = filter?.agentIds;
        if (!ids || ids.length === 0) { agentMap.clear(); return; }
        for (const id of ids) agentMap.delete(id);
      },
      list: async () => ({ items: [...agentMap.values()] }),
    },
    runs: {
      get: async ({ agentId, runId }) => runMap.get(agentId + ":" + runId) ?? null,
      create: async ({ run }) => { runMap.set(run.agentId + ":" + run.runId, run); return run; },
      update: async ({ run }) => { runMap.set(run.agentId + ":" + run.runId, run); return run; },
      delete: async ({ filter }) => {
        for (const [k, v] of runMap.entries()) {
          const matchAgent = !filter?.agentIds?.length || filter.agentIds.includes(v.agentId);
          const matchRun = !filter?.runIds?.length || filter.runIds.includes(v.runId);
          if (matchAgent && matchRun) runMap.delete(k);
        }
      },
      list: async ({ filter } = {}) => {
        const items = [...runMap.values()].filter((v) => {
          const matchAgent = !filter?.agentIds?.length || filter.agentIds.includes(v.agentId);
          const matchRun = !filter?.runIds?.length || filter.runIds.includes(v.runId);
          return matchAgent && matchRun;
        });
        return { items };
      },
    },
    checkpoints: {
      get: async ({ agentId, blobId }) => checkpointMap.get(agentId + ":" + blobId) ?? null,
      create: async ({ agentId, blobId, data }) => { checkpointMap.set(agentId + ":" + blobId, data); },
      update: async ({ agentId, blobId, data }) => { checkpointMap.set(agentId + ":" + blobId, data); },
      delete: async ({ filter }) => {
        for (const k of [...checkpointMap.keys()]) {
          const [aId, bId] = k.split(":");
          const matchAgent = !filter?.agentIds?.length || filter.agentIds.includes(aId);
          const matchBlob = !filter?.blobIds?.length || filter.blobIds.includes(bId);
          if (matchAgent && matchBlob) checkpointMap.delete(k);
        }
      },
      list: async () => ({ items: [] }),
    },
    runEvents: {
      append: async (input) => ({
        runId: input.runId,
        seq: 0,
        offset: "0",
        eventType: input.eventType,
        payload: input.payload,
        payloadRef: input.payloadRef ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdAt: Date.now(),
      }),
      list: async () => ({ items: [] }),
      delete: async () => {},
    },
  };
};

// Per-agent directory LocalAgentStore: O(1) per-thread metadata, runs, and raw binary checkpoint blobs.
// Avoids JsonlLocalAgentStore's O(N) full-file rewrites across all threads and lets Threadlines delete
// a thread's session files without spawning a stopped worker.
const createPerAgentFileStore = (rootDir) => {
  const safeSegment = (value) => encodeURIComponent(String(value));
  const agentDir = (agentId) => NodePath.join(rootDir, safeSegment(agentId));
  const agentMetaPath = (agentId) => NodePath.join(agentDir(agentId), "agent.json");
  const runsPath = (agentId) => NodePath.join(agentDir(agentId), "runs.json");
  const blobsDir = (agentId) => NodePath.join(agentDir(agentId), "blobs");
  const blobPath = (agentId, blobId) => NodePath.join(blobsDir(agentId), safeSegment(blobId));

  const agentLocks = new Map();
  const withAgentLock = (agentId, fn) => {
    const prev = agentLocks.get(agentId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.then(
      () => { if (agentLocks.get(agentId) === tail) agentLocks.delete(agentId); },
      () => { if (agentLocks.get(agentId) === tail) agentLocks.delete(agentId); },
    );
    agentLocks.set(agentId, tail);
    return next;
  };

  const writeJsonAtomic = async (filePath, value) => {
    await NodeFS.mkdir(NodePath.dirname(filePath), { recursive: true });
    const tmp = filePath + "." + process.pid + "." + NodeCrypto.randomBytes(4).toString("hex") + ".tmp";
    await NodeFS.writeFile(tmp, JSON.stringify(value), "utf8");
    await NodeFS.rename(tmp, filePath);
  };

  const readJsonOptional = async (filePath) => {
    try {
      const text = await NodeFS.readFile(filePath, "utf8");
      return JSON.parse(text);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
      throw err;
    }
  };

  const listAllAgentIds = async () => {
    try {
      const entries = await NodeFS.readdir(rootDir, { withFileTypes: true });
      const ids = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        try {
          ids.push(decodeURIComponent(entry.name));
        } catch {
          // Skip non-store directories.
        }
      }
      return ids;
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
  };

  const readAgentRuns = async (agentId) => {
    const parsed = await readJsonOptional(runsPath(agentId));
    return Array.isArray(parsed) ? parsed : [];
  };

  const paginateAgents = (items, filter) => {
    if (typeof sdk.paginateAgentDocuments === "function") {
      return sdk.paginateAgentDocuments(items, filter);
    }
    const filtered = filter?.cwd ? items.filter((a) => a.cwd === filter.cwd) : items;
    filtered.sort((a, b) => (b.updatedAt - a.updatedAt) || b.agentId.localeCompare(a.agentId));
    return { items: filtered };
  };

  const paginateRuns = (items, filter) => {
    if (typeof sdk.paginateRunDocuments === "function") {
      return sdk.paginateRunDocuments(items, filter);
    }
    items.sort((a, b) => (a.turnNumber - b.turnNumber) || a.runId.localeCompare(b.runId));
    return { items };
  };

  const paginateBlobs = (ids, filter) => {
    if (typeof sdk.paginateCheckpointBlobIds === "function") {
      return sdk.paginateCheckpointBlobIds(ids, filter);
    }
    ids.sort();
    return { items: ids };
  };

  return {
    persistRunEvents: false,
    agents: {
      get: async ({ agentId }) => readJsonOptional(agentMetaPath(agentId)),
      create: async ({ agent }) =>
        withAgentLock(agent.agentId, async () => {
          await writeJsonAtomic(agentMetaPath(agent.agentId), agent);
          return agent;
        }),
      update: async ({ agent }) =>
        withAgentLock(agent.agentId, async () => {
          await writeJsonAtomic(agentMetaPath(agent.agentId), agent);
          return agent;
        }),
      delete: async ({ filter } = {}) => {
        const candidateIds = filter?.agentIds?.length ? [...filter.agentIds] : await listAllAgentIds();
        for (const agentId of candidateIds) {
          await withAgentLock(agentId, async () => {
            if (filter?.cwd !== undefined) {
              const doc = await readJsonOptional(agentMetaPath(agentId));
              if (!doc || doc.cwd !== filter.cwd) return;
            }
            await NodeFS.rm(agentDir(agentId), { recursive: true, force: true });
          });
        }
      },
      list: async ({ filter } = {}) => {
        const ids = await listAllAgentIds();
        const docs = (await Promise.all(ids.map((agentId) => readJsonOptional(agentMetaPath(agentId))))).filter(Boolean);
        return paginateAgents(docs, filter);
      },
    },
    runs: {
      get: async ({ agentId, runId }) => {
        const runs = await readAgentRuns(agentId);
        return runs.find((r) => r.runId === runId) ?? null;
      },
      create: async ({ run }) =>
        withAgentLock(run.agentId, async () => {
          const runs = await readAgentRuns(run.agentId);
          const idx = runs.findIndex((r) => r.runId === run.runId);
          if (idx >= 0) runs[idx] = run;
          else runs.push(run);
          await writeJsonAtomic(runsPath(run.agentId), runs);
          return run;
        }),
      update: async ({ run }) =>
        withAgentLock(run.agentId, async () => {
          const runs = await readAgentRuns(run.agentId);
          const idx = runs.findIndex((r) => r.runId === run.runId);
          if (idx >= 0) runs[idx] = run;
          else runs.push(run);
          await writeJsonAtomic(runsPath(run.agentId), runs);
          return run;
        }),
      delete: async ({ filter } = {}) => {
        const targetAgents = filter?.agentIds?.length ? [...filter.agentIds] : await listAllAgentIds();
        const runIdSet = filter?.runIds?.length ? new Set(filter.runIds) : null;
        for (const agentId of targetAgents) {
          await withAgentLock(agentId, async () => {
            if (!runIdSet) {
              await NodeFS.rm(runsPath(agentId), { force: true });
              return;
            }
            const runs = await readAgentRuns(agentId);
            const next = runs.filter((r) => !runIdSet.has(r.runId));
            if (next.length !== runs.length) {
              await writeJsonAtomic(runsPath(agentId), next);
            }
          });
        }
      },
      list: async ({ filter } = {}) => {
        const targetAgents = filter?.agentIds?.length ? [...filter.agentIds] : await listAllAgentIds();
        const runIdSet = filter?.runIds?.length ? new Set(filter.runIds) : null;
        const collected = [];
        for (const agentId of targetAgents) {
          const runs = await readAgentRuns(agentId);
          for (const run of runs) {
            if (!runIdSet || runIdSet.has(run.runId)) collected.push(run);
          }
        }
        return paginateRuns(collected, filter);
      },
    },
    checkpoints: {
      get: async ({ agentId, blobId }) => {
        try {
          const buf = await NodeFS.readFile(blobPath(agentId, blobId));
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } catch (err) {
          if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
          throw err;
        }
      },
      create: async ({ agentId, blobId, data }) => {
        await NodeFS.mkdir(blobsDir(agentId), { recursive: true });
        const target = blobPath(agentId, blobId);
        const tmp = target + "." + process.pid + "." + NodeCrypto.randomBytes(4).toString("hex") + ".tmp";
        await NodeFS.writeFile(tmp, data);
        await NodeFS.rename(tmp, target);
      },
      update: async ({ agentId, blobId, data }) => {
        await NodeFS.mkdir(blobsDir(agentId), { recursive: true });
        const target = blobPath(agentId, blobId);
        const tmp = target + "." + process.pid + "." + NodeCrypto.randomBytes(4).toString("hex") + ".tmp";
        await NodeFS.writeFile(tmp, data);
        await NodeFS.rename(tmp, target);
      },
      delete: async ({ filter } = {}) => {
        const targetAgents = filter?.agentIds?.length ? [...filter.agentIds] : await listAllAgentIds();
        const blobIds = filter?.blobIds?.length ? filter.blobIds : null;
        for (const agentId of targetAgents) {
          if (!blobIds) {
            await NodeFS.rm(blobsDir(agentId), { recursive: true, force: true });
          } else {
            await Promise.all(blobIds.map((blobId) => NodeFS.rm(blobPath(agentId, blobId), { force: true }).catch(() => {})));
          }
        }
      },
      list: async ({ filter } = {}) => {
        const targetAgents = filter?.agentIds?.length ? [...filter.agentIds] : await listAllAgentIds();
        const blobIdSet = filter?.blobIds?.length ? new Set(filter.blobIds) : null;
        const collected = [];
        for (const agentId of targetAgents) {
          try {
            const entries = await NodeFS.readdir(blobsDir(agentId));
            for (const name of entries) {
              if (name.endsWith(".tmp")) continue;
              let blobId;
              try {
                blobId = decodeURIComponent(name);
              } catch {
                continue;
              }
              if (!blobIdSet || blobIdSet.has(blobId)) collected.push(blobId);
            }
          } catch (err) {
            if (!err || err.code !== "ENOENT") throw err;
          }
        }
        return paginateBlobs(collected, filter);
      },
    },
    runEvents: {
      append: async (input) => ({
        runId: input.runId,
        seq: 0,
        offset: "0",
        eventType: input.eventType,
        payload: input.payload,
        payloadRef: input.payloadRef ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdAt: Date.now(),
      }),
      list: async () => ({ items: [] }),
      delete: async () => {},
    },
  };
};

await NodeFS.mkdir(bootConfig.sessionsDir, { recursive: true });
await NodeFS.mkdir(NodePath.dirname(bootConfig.authFilePath), { recursive: true, mode: 0o700 });

const sdk = await import(pathToFileURL(bootConfig.sdkEntryPath).href);
const useHttp1ForAgent = await readUseHttp1FromCliConfig();
const wrappedStore = createPerAgentFileStore(bootConfig.sessionsDir);

sdk.Cursor.configure({
  local: {
    store: wrappedStore,
    useHttp1ForAgent: useHttp1ForAgent ? true : null,
    workspaceScanCacheTtlMs: 120_000,
  },
});

// In-memory notifier skips lazy-loading the local socket notifier chunk (~10 ms) and avoids
// creating per-worker Unix domain sockets / Windows named pipes.
const inMemoryNotifier = typeof sdk.createInMemoryRunEventNotifier === "function"
  ? sdk.createInMemoryRunEventNotifier()
  : undefined;

const platform = await sdk.createAgentPlatform({
  localStore: wrappedStore,
  ...(inMemoryNotifier ? { eventNotifier: inMemoryNotifier } : {}),
});
const ephemeralStore = createEphemeralStore();
let ephemeralPlatformPromise = null;
const getEphemeralPlatform = () => {
  if (!ephemeralPlatformPromise) {
    ephemeralPlatformPromise = sdk.createAgentPlatform({
      localStore: ephemeralStore,
      ...(inMemoryNotifier ? { eventNotifier: inMemoryNotifier } : {}),
    });
  }
  return ephemeralPlatformPromise;
};
const credentialStore = new sdk.FileCredentialStore(bootConfig.authFilePath);

const teamId = typeof bootConfig.teamId === "number" && Number.isSafeInteger(bootConfig.teamId) && bootConfig.teamId > 0
  ? bootConfig.teamId
  : undefined;

const resolveAuth = async () => {
  if (bootConfig.instanceEnvApiKey) {
    return { apiKey: bootConfig.instanceEnvApiKey, source: "instanceEnv" };
  }
  const stored = await credentialStore.load();
  if (stored?.apiKey) {
    const expired = typeof stored.apiKeyExpiresAtMs === "number" && stored.apiKeyExpiresAtMs <= Date.now();
    const endpointMatches =
      !stored.backendUrl || normalizeBackendUrl(stored.backendUrl) === configuredBackendUrl;
    if (!expired && endpointMatches) {
      return { apiKey: stored.apiKey, source: "stored", stored };
    }
  }
  if (inheritedProcessApiKey) {
    return { apiKey: inheritedProcessApiKey, source: "processEnv" };
  }
  return { apiKey: undefined, source: "none" };
};

const requireApiKey = async () => {
  const auth = await resolveAuth();
  if (!auth.apiKey) {
    throw new sdk.AuthenticationError("Not signed in. Sign in from Settings or configure an API key.");
  }
  return auth.apiKey;
};

// Prewarmed workspace executor LRU: holds ref-counted executor leases so new threads in the same
// repo hit the 0.1 ms executor cache without scanning rules/skills/ignore files on Send.
const MAX_PREWARM_ENTRIES = 4;
const PREWARM_IDLE_TTL_MS = 10 * 60 * 1000;
const prewarmEntries = new Map();

const releasePrewarmEntry = async (key) => {
  const entry = prewarmEntries.get(key);
  if (!entry) return;
  prewarmEntries.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    const release = await entry.promise;
    await release?.();
  } catch {
    // Ignore prewarm release errors.
  }
};

const releaseAllPrewarms = async () => {
  await Promise.allSettled([...prewarmEntries.keys()].map((key) => releasePrewarmEntry(key)));
};

const touchPrewarmTimer = (key, entry) => {
  if (entry.timer) clearTimeout(entry.timer);
  entry.lastUsedAt = Date.now();
  entry.timer = setTimeout(() => {
    void releasePrewarmEntry(key);
  }, PREWARM_IDLE_TTL_MS);
  entry.timer.unref?.();
};

const SETTING_SOURCES = ["project", "user", "team", "mdm", "plugins"];

// Check the version this worker actually loaded. A driver snapshot may already
// describe a newer installation while an old worker still holds its lease.
const sdkVersion = /^(\\d+)\\.(\\d+)\\.(\\d+)(-[^+]+)?(?:\\+.+)?$/.exec(bootConfig.sdkVersion);
const workerSupportsInteractiveCallbacks = (() => {
  if (!sdkVersion) return false;
  const minimum = ${JSON.stringify(MINIMUM_CURSOR_TOOL_APPROVAL_VERSION.split(".").map(Number))};
  for (const [index, required] of minimum.entries()) {
    const actual = Number(sdkVersion[index + 1]);
    if (actual !== required) return actual > required;
  }
  return !sdkVersion[4]; // A prerelease precedes the corresponding stable SDK.
})();

const pendingApprovals = new Map();
const pendingElicitations = new Map();

const wireApproval = (request) => {
  switch (request.kind) {
    case "shell":
    case "read":
    case "delete":
    case "mcp":
      return request;
    case "write": {
      const limit = 64 * 1024;
      if (Buffer.byteLength(request.diff) <= limit) return request;
      const bytes = Buffer.alloc(limit);
      const length = bytes.write(request.diff, 0, limit - 3);
      return { ...request, diff: bytes.toString("utf8", 0, length) + "…" };
    }
    default:
      return {
        kind: "unknown",
        original: request,
        ...(typeof request.toolCallId === "string" ? { toolCallId: request.toolCallId } : {}),
        ...(typeof request.reason === "string" ? { reason: request.reason } : {}),
      };
  }
};

const rejectCancelled = { kind: "rejected", reason: "Run cancelled." };

// Keep the callback tied to this agent handle even if its session key is reused.
const makeRunEvents = (sessionKey) => {
  let current = null;
  const finish = () => {
    const turn = current;
    current = null;
    if (!turn) return;
    for (const pending of pendingApprovals.values()) {
      if (pending.turn === turn) pending.abort();
    }
    for (const pending of pendingElicitations.values()) {
      if (pending.turn === turn) pending.abort();
    }
  };
  const begin = () => {
    finish();
    const buffer = [];
    const turn = {
      runId: null,
      publish(event) {
        if (turn.runId === null) buffer.push(event);
        else emitEvent({ ...event, sessionKey, runId: turn.runId });
      },
      attach(runId) {
        turn.runId = runId;
        for (const event of buffer) turn.publish(event);
        buffer.length = 0;
      },
    };
    current = turn;
    return turn;
  };
  const onToolApproval = async (request, { signal }) => {
    const turn = current;
    if (!turn || signal.aborted) return rejectCancelled;
    const approvalId = NodeCrypto.randomUUID();
    const payload = wireApproval(request);
    return new Promise((resolve) => {
      const cleanup = () => {
        pendingApprovals.delete(approvalId);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        turn.publish({ type: "run.approval_aborted", approvalId });
        resolve(rejectCancelled);
      };
      pendingApprovals.set(approvalId, { sessionKey, turn, cleanup, abort, resolve, finish });
      signal.addEventListener("abort", abort, { once: true });
      turn.publish({ type: "run.approval_request", approvalId, request: payload });
    });
  };
  const onMcpElicitation = async (request) => {
    const turn = current;
    if (!turn) return { action: "cancel" };
    if (request.mode !== "url") return { action: "decline" };
    // Server-provided elicitation ids can repeat across servers and subagents.
    const elicitationRequestId = NodeCrypto.randomUUID();
    return new Promise((resolve) => {
      const abort = () => {
        pendingElicitations.delete(elicitationRequestId);
        turn.publish({ type: "run.elicitation_aborted", elicitationRequestId });
        resolve({ action: "cancel" });
      };
      pendingElicitations.set(elicitationRequestId, { sessionKey, turn, abort, resolve });
      turn.publish({ type: "run.elicitation_request", elicitationRequestId, request });
    });
  };
  return { begin, finish, onToolApproval, onMcpElicitation };
};

const buildStableAgentOptions = ({
  cwd, apiKey, model, mode, autoReview, sandboxEnabled, toolApprovalEnabled,
  hostMcpBridgeUrls, name, onConnectionStateChange,
}, events) => ({
  model,
  apiKey,
  ...(teamId !== undefined ? { teamId } : {}),
  ...(mode ? { mode } : {}),
  ...(name ? { name } : {}),
  local: {
    cwd,
    store: wrappedStore,
    settingSources: SETTING_SOURCES,
    autoReview: Boolean(autoReview || (toolApprovalEnabled && !workerSupportsInteractiveCallbacks)),
    sandboxOptions: {
      enabled: Boolean(sandboxEnabled || (toolApprovalEnabled && !workerSupportsInteractiveCallbacks)) && process.platform !== "win32",
    },
    // Sign-in can require user input even in Full Access. Prewarms have no run events.
    ...(events && workerSupportsInteractiveCallbacks ? { onMcpElicitation: events.onMcpElicitation } : {}),
    ...(toolApprovalEnabled && workerSupportsInteractiveCallbacks ? { onToolApproval: events.onToolApproval } : {}),
    enableAgentRetries: true,
    // The SDK reuses a warmed workspace only for the same URLs in the same order.
    ...(hostMcpBridgeUrls && hostMcpBridgeUrls.length > 0 ? { hostMcpBridgeUrls: [...hostMcpBridgeUrls].sort() } : {}),
    ...(onConnectionStateChange ? { onConnectionStateChange } : {}),
  },
});

const sessions = new Map();
const makeSession = (params, agent, events) => ({
  sessionKey: params.sessionKey,
  cwd: params.cwd,
  agent,
  agentId: agent.agentId,
  events,
  activeRun: null,
  /** The send that has not become a run yet. */
  starting: null,
  /** Settles once the last start is running, failed, or stopped for good. */
  lastStart: Promise.resolve(),
  processes: new Map(),
  shellCalls: new Map(),
  commandScan: Promise.resolve(),
});

/** Gives up before the caller does, so nothing happens to the chat after it was told of a failure. */
const waitForLastStart = async (state, waitMs) => {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error("Grok Build is still ending the message you stopped. Try again in a moment."),
      { code: "start_pending" },
    )), waitMs);
  });
  try {
    await Promise.race([state?.lastStart, late]);
  } finally {
    clearTimeout(timer);
  }
};

const activeLogins = new Map();
// Generations still going, by request id, so one nobody waits for any more can be ended.
const activeTextGenerations = new Map();

const makeConnectionListener = (sessionKey) => (state) => {
  if (!state || typeof state !== "object") return;
  emitEvent({
    type: "run.connection_state",
    sessionKey,
    state: state.state === "reconnecting" ? "reconnecting" : "connected",
    ...(typeof state.attempt === "number" ? { attempt: state.attempt } : {}),
    ...(typeof state.trigger?.errorClass === "string" ? { errorClass: state.trigger.errorClass } : {}),
    ...(typeof state.trigger?.stallAborted === "boolean" ? { stallAborted: state.trigger.stallAborted } : {}),
  });
};

const attachRunLifecycle = (sessionKey, sessionState, run, turn) => {
  const runId = run.id;
  sessionState.activeRun = run;
  turn.attach(runId);

  // Pump stream messages (usage, summary, status, task) without blocking agent.send return.
  // Capture any rich SDK error thrown by run.stream() (e.g. RateLimitError with retryAfterMs/rateLimit)
  // so it is not lost if run.wait() returns a plain RunError.
  let streamError = null;
  const streamTask = (async () => {
    try {
      for await (const msg of run.stream()) {
        if (msg && typeof msg === "object") {
          emitEvent({ type: "run.sdk_message", sessionKey, runId, message: msg });
        }
      }
    } catch (err) {
      streamError = err;
    }
  })();

  void (async () => {
    try {
      const result = await run.wait();
      await streamTask;
      await noticeBackgroundCommands(sessionState);
      const mergedError =
        result.status === "error"
          ? mergeSerializedErrors(result.error, streamError)
          : result.error
            ? serializeError(result.error)
            : undefined;
      const modelId =
        typeof result.model?.id === "string" && result.model.id.trim().length > 0
          ? result.model.id.trim()
          : undefined;
      emitEvent({
        type: "run.completed",
        sessionKey,
        runId,
        status: result.status,
        ...(typeof result.result === "string" ? { result: result.result } : {}),
        ...(modelId ? { modelId } : {}),
        ...(mergedError ? { error: mergedError } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
      });
    } catch (err) {
      await streamTask;
      emitEvent({
        type: "run.completed",
        sessionKey,
        runId,
        status: "error",
        error: mergeSerializedErrors(err, streamError),
      });
    } finally {
      if (sessionState.activeRun === run) {
        sessionState.events.finish();
        sessionState.activeRun = null;
        sessionState.shellCalls.clear();
      }
    }
  })();
};

let localRuntimePreloadPromise = null;
// Off-critical-path preload of the SDK's lazy local-executor chunks (614.js / 720.js) with
// settingSources: [] so zero network calls or workspace scans happen. Cuts the first real repo
// prewarm / turn start by ~350-400 ms once the instance is authenticated.
const scheduleLocalRuntimePreload = () => {
  if (localRuntimePreloadPromise || typeof platform.prewarmLocalWorkspace !== "function") return;
  localRuntimePreloadPromise = (async () => {
    try {
      const preloadDir = NodePath.join(bootConfig.sessionsDir, ".preload");
      await NodeFS.mkdir(preloadDir, { recursive: true });
      const release = await platform.prewarmLocalWorkspace({
        model: { id: "default" },
        apiKey: "preload",
        local: { cwd: preloadDir, settingSources: [] },
      });
      await release?.();
    } catch {
      // Pure optimization; ignore failures.
    }
  })();
};

const handleRequest = async (id, method, params, onAfterResponse) => {
  switch (method) {
    case "ping":
      setImmediate(() => scheduleLocalRuntimePreload());
      return { ok: true, sdkVersion: bootConfig.sdkVersion };

    case "auth.status": {
      const auth = await resolveAuth();
      if (!auth.apiKey) {
        return { authenticated: false, source: "none" };
      }
      let email = auth.stored?.email;
      let apiKeyName;
      let userId;
      if (params?.fetchIdentity) {
        try {
          const me = await sdk.Cursor.me({ apiKey: auth.apiKey, ...(teamId !== undefined ? { teamId } : {}) });
          email = me.userEmail ?? email;
          apiKeyName = me.apiKeyName;
          userId = me.userId;
        } catch (err) {
          if (err instanceof sdk.AuthenticationError || err?.status === 401) {
            return { authenticated: false, source: "none" };
          }
          // Transient network failure keeps local stored status without logging the user out.
        }
      }
      setImmediate(() => scheduleLocalRuntimePreload());
      return {
        authenticated: true,
        source: auth.source,
        ...(email ? { email } : {}),
        ...(apiKeyName ? { apiKeyName } : {}),
        ...(typeof userId === "number" ? { userId } : {}),
        ...(typeof auth.stored?.apiKeyExpiresAtMs === "number" ? { apiKeyExpiresAtMs: auth.stored.apiKeyExpiresAtMs } : {}),
        ...(auth.stored?.backendUrl ? { backendUrl: auth.stored.backendUrl } : {}),
      };
    }

    case "auth.login": {
      const controller = new AbortController();
      activeLogins.set(id, controller);
      try {
        const result = await sdk.Cursor.auth.login({
          openBrowser: false,
          ...(bootConfig.apiEndpoint ? { backendUrl: bootConfig.apiEndpoint } : {}),
          apiKeyName: params?.apiKeyName || "Threadlines",
          store: credentialStore,
          signal: controller.signal,
          onLoginUrl: (url) => {
            emitEvent({ type: "auth.login.url", loginRequestId: id, url });
          },
        });
        await releaseAllPrewarms();
        return {
          ...(result.email ? { email: result.email } : {}),
          ...(typeof result.apiKeyExpiresAtMs === "number" ? { apiKeyExpiresAtMs: result.apiKeyExpiresAtMs } : {}),
        };
      } finally {
        activeLogins.delete(id);
      }
    }

    case "auth.login.cancel": {
      const controller = activeLogins.get(params?.loginRequestId);
      if (controller) {
        controller.abort();
        activeLogins.delete(params.loginRequestId);
        return { cancelled: true };
      }
      return { cancelled: false };
    }

    case "auth.logout": {
      await sdk.Cursor.auth.logout({ store: credentialStore });
      await releaseAllPrewarms();
      return { ok: true };
    }

    case "models.list": {
      const apiKey = await requireApiKey();
      const models = await sdk.Cursor.models.list({
        apiKey,
        ...(teamId !== undefined ? { teamId } : {}),
      });
      // Populate platform's internal local model catalog cache so the first create/send skips a network wait.
      const defaultId = models[0]?.id ?? "default";
      void platform.resolveLocalModelSelection({ id: defaultId }, apiKey, teamId).catch(() => {});
      return { models };
    }

    case "workspace.prewarm": {
      const auth = await resolveAuth();
      if (!auth.apiKey) {
        return { warmed: false };
      }
      const keyHash = NodeCrypto.createHash("sha256").update(auth.apiKey).digest("hex").slice(0, 16);
      const bridgeUrls = [...(params.hostMcpBridgeUrls ?? [])].sort();
      const cacheKey = JSON.stringify([
        params.cwd,
        keyHash,
        teamId ?? null,
        Boolean(params.autoReview),
        Boolean(params.sandboxEnabled && process.platform !== "win32"),
        bridgeUrls,
      ]);
      const existing = prewarmEntries.get(cacheKey);
      if (existing) {
        touchPrewarmTimer(cacheKey, existing);
        await existing.promise;
        return { warmed: true, cacheHit: true };
      }
      if (prewarmEntries.size >= MAX_PREWARM_ENTRIES) {
        let oldestKey;
        let oldestTime = Infinity;
        for (const [k, v] of prewarmEntries.entries()) {
          if (v.lastUsedAt < oldestTime) {
            oldestTime = v.lastUsedAt;
            oldestKey = k;
          }
        }
        if (oldestKey) await releasePrewarmEntry(oldestKey);
      }
      const opts = buildStableAgentOptions({
        cwd: params.cwd,
        apiKey: auth.apiKey,
        model: { id: "default" },
        autoReview: Boolean(params.autoReview),
        sandboxEnabled: Boolean(params.sandboxEnabled),
        hostMcpBridgeUrls: bridgeUrls,
      });
      const entry = {
        cwd: params.cwd,
        lastUsedAt: Date.now(),
        timer: null,
        promise: platform.prewarmLocalWorkspace(opts),
      };
      prewarmEntries.set(cacheKey, entry);
      touchPrewarmTimer(cacheKey, entry);
      try {
        await entry.promise;
        return { warmed: true, cacheHit: false };
      } catch {
        prewarmEntries.delete(cacheKey);
        if (entry.timer) clearTimeout(entry.timer);
        return { warmed: false };
      }
    }

    case "workspace.release": {
      const targetCwd = typeof params?.cwd === "string" ? params.cwd : "";
      if (!targetCwd) return { released: 0 };
      const matchingKeys = [];
      for (const [key, entry] of prewarmEntries.entries()) {
        if (entry.cwd === targetCwd) {
          matchingKeys.push(key);
        }
      }
      await Promise.allSettled(matchingKeys.map((key) => releasePrewarmEntry(key)));
      return { released: matchingKeys.length };
    }

    case "agent.create": {
      const apiKey = await requireApiKey();
      const existing = sessions.get(params.sessionKey);
      if (existing) {
        existing.events.finish();
        try { existing.agent.close(); } catch {}
        sessions.delete(params.sessionKey);
      }
      const events = makeRunEvents(params.sessionKey);
      const opts = buildStableAgentOptions({
        ...params,
        apiKey,
        onConnectionStateChange: makeConnectionListener(params.sessionKey),
      }, events);
      const agent = await platform.createAgent(opts);
      sessions.set(params.sessionKey, makeSession(params, agent, events));
      return { agentId: agent.agentId, sdkVersion: bootConfig.sdkVersion };
    }

    case "agent.resume": {
      const apiKey = await requireApiKey();
      const storedAgent = await wrappedStore.agents.get({ agentId: params.agentId });
      if (!storedAgent) {
        return { resumed: false };
      }
      const existing = sessions.get(params.sessionKey);
      if (existing) {
        existing.events.finish();
        try { existing.agent.close(); } catch {}
        sessions.delete(params.sessionKey);
      }
      const events = makeRunEvents(params.sessionKey);
      const opts = buildStableAgentOptions({
        ...params,
        apiKey,
        onConnectionStateChange: makeConnectionListener(params.sessionKey),
      }, events);
      try {
        const agent = await platform.resumeAgent(params.agentId, opts);
        sessions.set(params.sessionKey, makeSession(params, agent, events));
        return { resumed: true, agentId: agent.agentId, sdkVersion: bootConfig.sdkVersion };
      } catch (err) {
        if (err instanceof sdk.AgentNotFoundError || err?.code === "agent_not_found") {
          return { resumed: false };
        }
        throw err;
      }
    }

    case "agent.send": {
      const state = sessions.get(params.sessionKey);
      if (!state) {
        throw new sdk.AgentNotFoundError("Session is not active in worker: " + params.sessionKey);
      }
      const message =
        params.images && params.images.length > 0
          ? { text: params.text, images: params.images }
          : params.text;
      const turn = state.events.begin();
      const start = { cancelled: false, cancel: () => {} };
      const cancelled = new Promise((resolve) => {
        start.cancel = () => {
          start.cancelled = true;
          resolve();
        };
      });
      state.starting = start;
      // The SDK can't cut a start short, and a message sent before it ends can share its run. So a
      // stopped start ends here at once, and the next one waits until the SDK is done with it.
      const previousStart = state.lastStart;
      const started = (async () => {
        await previousStart;
        if (start.cancelled) return undefined;
        return await chatContext.run(state, () => state.agent.send(message, {
          ...(params.model ? { model: params.model } : {}),
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
          ...(params.force ? { local: { force: true } } : {}),
          onDelta: ({ update }) => {
            noteToolUpdate(state, update);
            turn.publish({ type: "run.delta", update });
          },
        }));
      })();
      state.lastStart = started
        .then(async (run) => {
          if (!run || !start.cancelled) return;
          await run.cancel().catch(() => {});
          await run.wait();
        })
        .catch(() => {});
      try {
        const run = await Promise.race([started, cancelled]);
        if (!run) {
          throw Object.assign(new Error("Stopped before it started."), { code: "start_cancelled" });
        }
        // Publish early events in order after the run id reaches the adapter.
        onAfterResponse(() => attachRunLifecycle(params.sessionKey, state, run, turn));
        return { runId: run.id, ...(run.requestId ? { requestId: run.requestId } : {}) };
      } catch (error) {
        state.events.finish();
        throw error;
      } finally {
        state.starting = null;
      }
    }

    case "agent.background.stop": {
      const processes = [...(sessions.get(params.sessionKey)?.processes.values() ?? [])];
      const entry = processes.find((candidate) => candidate.taskId === params.taskId);
      if (entry) stopCommand(entry);
      return { stopping: entry !== undefined };
    }

    case "agent.elicitation.respond": {
      const pending = pendingElicitations.get(params.elicitationRequestId);
      if (!pending || pending.sessionKey !== params.sessionKey) return { resolved: false };
      pendingElicitations.delete(params.elicitationRequestId);
      onAfterResponse(() => pending.resolve(params.response));
      return { resolved: true };
    }

    case "agent.approval.respond": {
      const pending = pendingApprovals.get(params.approvalId);
      if (!pending || pending.sessionKey !== params.sessionKey) return { resolved: false };
      pending.cleanup();
      onAfterResponse(() => {
        pending.resolve(params.decision);
        // Cancelling an approval interrupts the run without an agent.cancel RPC.
        if (params.decision.interrupt) pending.finish();
      });
      return { resolved: true };
    }

    case "agent.steer": {
      const state = sessions.get(params.sessionKey);
      const run = state?.activeRun;
      if (!run || typeof run.steer !== "function") {
        return { outcome: "revert_to_followup" };
      }
      const outcome = await run.steer(params.text);
      if (typeof outcome === "string") {
        return { outcome };
      }
      return { outcome: "queued" };
    }

    case "agent.cancel": {
      const state = sessions.get(params.sessionKey);
      const run = state?.activeRun;
      state?.events.finish();
      if (state?.starting) {
        state.starting.cancel();
        return { cancelled: true };
      }
      if (!run) return { cancelled: false };
      await run.cancel();
      return { cancelled: true };
    }

    case "agent.summarize": {
      const state = sessions.get(params.sessionKey);
      if (!state) {
        throw new sdk.AgentNotFoundError("Session is not active in worker: " + params.sessionKey);
      }
      await waitForLastStart(state, params.startWaitMs);
      const turn = state.events.begin();
      const run = await state.agent.summarize().catch((error) => {
        state.events.finish();
        throw error;
      });
      onAfterResponse(() => attachRunLifecycle(params.sessionKey, state, run, turn));
      return { runId: run.id, ...(run.requestId ? { requestId: run.requestId } : {}) };
    }

    case "agent.rewind": {
      await waitForLastStart(sessions.get(params.sessionKey), params.startWaitMs);
      const agentDoc = await wrappedStore.agents.get({ agentId: params.agentId });
      if (!agentDoc) return { rolledBack: false };
      const allRuns = [];
      let cursor;
      do {
        const page = await wrappedStore.runs.list({
          filter: { agentIds: [params.agentId], ...(cursor ? { cursor } : {}) },
        });
        allRuns.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      allRuns.sort((a, b) => (a.turnNumber - b.turnNumber) || (a.createdAt - b.createdAt));
      const targetIndex = allRuns.findIndex((r) => r.runId === params.targetRunId);
      if (targetIndex < 0) return { rolledBack: false };
      const targetRun = allRuns[targetIndex];
      const rewindCheckpoint = targetRun.startCheckpointRef ?? null;
      const runsToDelete = allRuns.slice(targetIndex).map((r) => r.runId);
      if (runsToDelete.length > 0) {
        await wrappedStore.runs.delete({ filter: { agentIds: [params.agentId], runIds: runsToDelete } });
      }
      await wrappedStore.agents.update({
        agent: {
          ...agentDoc,
          latestCheckpoint: rewindCheckpoint,
          activeRunId: null,
          status: "idle",
          updatedAt: Date.now(),
        },
      });
      const existing = sessions.get(params.sessionKey);
      if (existing) {
        existing.events.finish();
        try { existing.agent.close(); } catch {}
        sessions.delete(params.sessionKey);
      }
      return { rolledBack: true, clearedAll: rewindCheckpoint === null };
    }

    case "agent.close": {
      const state = sessions.get(params.sessionKey);
      if (!state) return { closed: false };
      sessions.delete(params.sessionKey);
      state.events.finish();
      state.starting?.cancel();
      try {
        if (state.activeRun) {
          await state.activeRun.cancel().catch(() => {});
        }
        await state.agent[Symbol.asyncDispose]().catch(() => state.agent.close());
      } catch {
        try { state.agent.close(); } catch {}
      }
      if (params.deleteFromStore) {
        await wrappedStore.runs.delete({ filter: { agentIds: [state.agentId] } }).catch(() => {});
        await wrappedStore.checkpoints.delete({ filter: { agentIds: [state.agentId] } }).catch(() => {});
        await wrappedStore.agents.delete({ filter: { agentIds: [state.agentId] } }).catch(() => {});
      }
      return { closed: true };
    }

    case "agent.usage": {
      const agentId = typeof params?.agentId === "string" ? params.agentId : "";
      if (!agentId) {
        throw new sdk.ConfigurationError("agentId is required for agent.usage.");
      }
      const runDoc =
        typeof params?.runId === "string" && params.runId.length > 0
          ? await wrappedStore.runs.get({ agentId, runId: params.runId }).catch(() => null)
          : null;
      const runUsageRef =
        typeof runDoc?.usageRef === "string" && runDoc.usageRef.trim().length > 0
          ? runDoc.usageRef.trim()
          : undefined;
      const state = sessions.get(params.sessionKey);
      let usageResult;
      if (state && state.agentId === agentId && typeof state.agent.getUsage === "function") {
        usageResult = await state.agent.getUsage();
      } else {
        const apiKey = await requireApiKey();
        usageResult = await sdk.Agent.getUsage(agentId, {
          apiKey,
          ...(teamId !== undefined ? { teamId } : {}),
        });
      }
      return {
        usage: usageResult.usage,
        ...(usageResult.cost ? { cost: usageResult.cost } : {}),
        runs: Array.isArray(usageResult.runs) ? usageResult.runs : [],
        ...(runUsageRef ? { runUsageRef } : {}),
      };
    }

    case "textgen.run": {
      const generation = { cancelled: false, cancel: null };
      activeTextGenerations.set(id, generation);
      let agent;
      try {
        const throwIfCancelled = () => {
          if (!generation.cancelled) return;
          throw Object.assign(new Error("Text generation was cancelled."), { code: "cancelled" });
        };
        const apiKey = await requireApiKey();
        const ephemeralPlatform = await getEphemeralPlatform();
        throwIfCancelled();
        agent = await ephemeralPlatform.createAgent({
          model: params.model,
          apiKey,
          ...(teamId !== undefined ? { teamId } : {}),
          tools: [],
          local: {
            fs: sdk.tempFs({}),
            store: ephemeralStore,
            settingSources: [],
            enableAgentRetries: true,
          },
        });
        throwIfCancelled();
        let collected = "";
        let endedTurnsUsage = null;
        let openTurnModelCalls = [];
        let sdkMessageUsage = null;
        const sumUsages = (items) => {
          let inputTokens = 0;
          let outputTokens = 0;
          let cacheReadTokens = 0;
          let cacheWriteTokens = 0;
          let reasoningTokens = 0;
          let totalTokens = 0;
          let any = false;
          for (const item of items) {
            if (!item || typeof item !== "object") continue;
            const inc = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
            const i = inc(item.inputTokens);
            const o = inc(item.outputTokens);
            const cr = inc(item.cacheReadTokens);
            const cw = inc(item.cacheWriteTokens);
            const r = inc(item.reasoningTokens);
            const t = inc(item.totalTokens);
            if (i || o || cr || cw || r || t) {
              any = true;
              inputTokens += i;
              outputTokens += o;
              cacheReadTokens += cr;
              cacheWriteTokens += cw;
              reasoningTokens += r;
              totalTokens += t;
            }
          }
          if (!any) return null;
          return {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens,
            ...(totalTokens > 0 ? { totalTokens } : {}),
          };
        };
        const run = await agent.send(params.prompt, {
          onDelta: ({ update }) => {
            if (update?.type === "text-delta" && typeof update.text === "string") {
              collected += update.text;
            } else if (update?.type === "turn-ended" && update.usage) {
              endedTurnsUsage = sumUsages([endedTurnsUsage, update.usage]);
              openTurnModelCalls = [];
            } else if (update?.type === "model-call-completed" && update.usage) {
              openTurnModelCalls.push(update.usage);
            }
          },
        });
        // The SDK can't cut a start short, so a cancel that came during it lands here.
        // Closing the agent is the way left to end a run that refuses it.
        generation.cancel = async () => {
          try { await run.cancel(); } catch { agent.close(); }
        };
        if (generation.cancelled) await generation.cancel().catch(() => {});
        let streamError = null;
        const streamTask =
          typeof run.stream === "function"
            ? (async () => {
                try {
                  for await (const msg of run.stream()) {
                    if (msg?.type === "usage" && msg.usage) {
                      sdkMessageUsage = msg.usage;
                    }
                  }
                } catch (err) {
                  streamError = err;
                }
              })()
            : Promise.resolve();
        const result = await run.wait();
        await streamTask;
        if (result.status !== "finished") {
          const merged = mergeSerializedErrors(result.error, streamError);
          const err = new Error(
            merged?.message || "Text generation ended with status " + result.status,
          );
          if (merged) Object.assign(err, merged);
          throw err;
        }
        const usage =
          result.usage ??
          sumUsages([endedTurnsUsage, ...openTurnModelCalls]) ??
          sdkMessageUsage;
        return {
          text:
            typeof result.result === "string" && result.result.length > 0
              ? result.result
              : collected,
          ...(usage ? { usage } : {}),
        };
      } finally {
        activeTextGenerations.delete(id);
        if (agent) {
          try { agent.close(); } catch {}
          await ephemeralStore.runs.delete({ filter: { agentIds: [agent.agentId] } }).catch(() => {});
          await ephemeralStore.checkpoints.delete({ filter: { agentIds: [agent.agentId] } }).catch(() => {});
          await ephemeralStore.agents.delete({ filter: { agentIds: [agent.agentId] } }).catch(() => {});
        }
      }
    }

    case "textgen.cancel": {
      const generation = activeTextGenerations.get(params.requestId);
      if (!generation) return { cancelled: false };
      generation.cancelled = true;
      if (generation.cancel) await generation.cancel();
      return { cancelled: true };
    }

    case "shutdown": {
      for (const controller of activeLogins.values()) controller.abort();
      activeLogins.clear();
      // First, since this process gets little time and closing an agent ends its background commands.
      for (const state of sessions.values()) {
        state.events.finish();
        try { state.agent.close(); } catch {}
      }
      sessions.clear();
      await releaseAllPrewarms();
      await sdk.Agent.disposeLocalStores().catch(() => {});
      return { ok: true };
    }

    default:
      throw new Error("Unknown Cursor SDK worker method: " + String(method));
  }
};

const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = typeof parsed?.id === "string" ? parsed.id : "";
  const method = parsed?.method;
  const params = parsed?.params ?? {};
  void (async () => {
    const postResponseHooks = [];
    try {
      const result = await handleRequest(id, method, params, (fn) => postResponseHooks.push(fn));
      emitFrame({ type: "response", id, ok: true, result });
      for (const fn of postResponseHooks) {
        fn();
      }
      if (method === "shutdown") {
        setImmediate(() => process.exit(0));
      }
    } catch (err) {
      emitFrame({ type: "response", id, ok: false, error: serializeError(err) });
    }
  })();
});

rl.on("close", () => {
  void handleRequest("eof", "shutdown", {}, () => {}).finally(() => process.exit(0));
});
`;

export function cursorSdkWorkerFileName(source: string = CURSOR_SDK_WORKER_SOURCE): string {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
  return `worker-${hash}.mjs`;
}

/**
 * Writes the worker ESM entrypoint under `<stateDir>/tools/cursor-sdk/workers/`
 * with an atomic temp-file rename and best-effort cleanup of older worker hashes.
 */
export async function materializeCursorSdkWorker(stateDir: string): Promise<string> {
  const dir = cursorSdkWorkersDir(stateDir);
  const fileName = cursorSdkWorkerFileName();
  const target = NodePath.join(dir, fileName);
  await NodeFS.mkdir(dir, { recursive: true });
  try {
    const stat = await NodeFS.stat(target);
    if (stat.isFile()) return target;
  } catch {
    // Not written yet.
  }
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await NodeFS.writeFile(tmp, CURSOR_SDK_WORKER_SOURCE, { encoding: "utf8", mode: 0o600 });
  try {
    await NodeFS.rename(tmp, target);
  } catch (err) {
    await NodeFS.rm(tmp, { force: true }).catch(() => {});
    const stat = await NodeFS.stat(target).catch(() => null);
    if (!stat?.isFile()) throw err;
  }
  // Best-effort cleanup of older worker builds.
  const entries = await NodeFS.readdir(dir).catch(() => [] as Array<string>);
  await Promise.all(
    entries
      .filter((name) => name !== fileName && name.startsWith("worker-") && name.endsWith(".mjs"))
      .map((name) => NodeFS.rm(NodePath.join(dir, name), { force: true }).catch(() => {})),
  );
  return target;
}

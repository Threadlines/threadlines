import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vitest";

import { managedNodeReleaseFor } from "../managedRuntime/ManagedNode.ts";
import type { CursorSdkWorkerEvent } from "./CursorSdkProtocol.ts";
import {
  CURSOR_SDK_PINNED_VERSION,
  type CursorSdkInstalled,
  type CursorSdkManagedRuntime,
} from "./CursorSdkRuntime.ts";
import {
  makeCursorSdkWorkerClient,
  type CursorSdkWorkerClientShape,
  type CursorSdkWorkerError,
} from "./CursorSdkWorkerClient.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFS.rm(dir, { recursive: true, force: true })),
  );
});

const FAKE_SDK_MODULE = `
import { spawn } from "node:child_process";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

// Simulate @cursor/sdk noisy startup logging directly to stdout & console.log!
process.stdout.write("NOISY_SDK_STDOUT_LINE\\n");
console.log("NOISY_CONSOLE_LOG_LINE", { a: 1 });

export class AuthenticationError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthenticationError";
    this.status = 401;
  }
}

export class AgentNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "AgentNotFoundError";
    this.code = "agent_not_found";
  }
}

export class RateLimitError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = "RateLimitError";
    this.status = 429;
    this.code = opts.code ?? "PRO_USER_USAGE_LIMIT";
    this.retryAfterMs = opts.retryAfterMs;
    this.rateLimit = opts.rateLimit;
  }
}

export class FileCredentialStore {
  constructor(filePath) {
    this.filePath = filePath;
  }
  async load() {
    try {
      return JSON.parse(await NodeFS.readFile(this.filePath, "utf8"));
    } catch {
      return null;
    }
  }
  async save(data) {
    await NodeFS.mkdir(NodePath.dirname(this.filePath), { recursive: true, mode: 0o700 });
    await NodeFS.writeFile(this.filePath, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  }
  async clear() {
    await NodeFS.rm(this.filePath, { force: true });
  }
}

export const tempFs = () => ({ kind: "tempFs" });
export const createInMemoryRunEventNotifier = () => ({ kind: "inMemory" });

let prewarmCount = 0;
// The SDK reuses a warmed workspace only when all of these match, order included.
const warmedWorkspaces = new Set();
const workspaceKey = ({ local, teamId }) => JSON.stringify([
  local.cwd, teamId, local.settingSources, local.sandboxOptions, local.autoReview,
  local.enableAgentRetries, local.hostMcpBridgeUrls,
]);
let agentCounter = 0;
let runCounter = 0;
const hangingRuns = [];

export const Cursor = {
  configure: () => {},
  me: async ({ apiKey }) => ({ userEmail: "dev@example.com", userId: 42, apiKeyName: apiKey }),
  models: {
    list: async () => [{ id: "default", displayName: "Auto", isDefault: true }],
  },
  auth: {
    login: async ({ onLoginUrl, store, signal }) => {
      onLoginUrl("https://cursor.com/loginDeepControl?code=test-123");
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 40);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("Login aborted"));
        });
      });
      await store.save({ apiKey: "stored-oauth-key", email: "oauth@example.com" });
      return { email: "oauth@example.com", apiKeyExpiresAtMs: Date.now() + 60_000 };
    },
    logout: async ({ store }) => {
      await store.clear();
    },
  },
};

export const Agent = {
  disposeLocalStores: async () => {},
  getUsage: async (agentId) => ({
    usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    cost: { rawCostCents: 12, chargedCents: 10 },
    runs: [
      {
        runId: "usage-ref-static-" + agentId,
        usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        cost: { rawCostCents: 12, chargedCents: 10 },
      },
    ],
  }),
};

export async function createAgentPlatform({ localStore }) {
  return {
    prewarmLocalWorkspace: async (opts) => {
      if (opts?.local?.onMcpElicitation) throw new Error("Unexpected prewarm handler");
      // Ignore internal empty-source preload from counting against repo prewarms.
      if (opts?.local?.settingSources?.length > 0) {
        prewarmCount += 1;
        warmedWorkspaces.add(workspaceKey(opts));
      }
      return async () => {};
    },
    resolveLocalModelSelection: async (sel) => sel,
    createAgent: async (opts) => {
      const agentId = "agent-" + (++agentCounter);
      await localStore.agents.create({
        agent: {
          agentId,
          cwd: opts.local?.cwd ?? "/tmp",
          status: "idle",
          latestCheckpoint: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
      return makeAgentHandle(agentId, localStore, opts);
    },
    resumeAgent: async (agentId, opts) => {
      const existing = await localStore.agents.get({ agentId });
      if (!existing) throw new AgentNotFoundError("Missing " + agentId);
      return makeAgentHandle(agentId, localStore, opts);
    },
  };
}

// Leaves a command running the way the SDK does: in a process group of its own, with a record
// in the folder every chat in the repo shares.
async function runInBackground(cwd, onDelta) {
  const toolCall = { type: "shell", args: { command: "npm run dev" } };
  onDelta({ update: { type: "tool-call-started", callId: "call-dev", toolCall } });
  const child = spawn(
    process.execPath,
    ["-e", "process.stdin.resume().on('end', () => process.exit(0))"],
    { detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
  );
  const dir = NodePath.join(
    process.env.CURSOR_DATA_DIR,
    "projects",
    cwd.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, ""),
    "terminals",
  );
  await NodeFS.mkdir(dir, { recursive: true });
  const record = (command, status, startedAt) => [
    "---", "pid: " + child.pid, "cwd: " + JSON.stringify(cwd), "command: " + JSON.stringify(command),
    "status: " + status.padEnd(9), "started_at: " + startedAt, "---", "",
  ].join("\\n");
  // Left by earlier processes that had the same pid.
  const now = new Date().toISOString();
  await NodeFS.writeFile(NodePath.join(dir, "1.txt"), record("old command", "running", "2020-01-01T00:00:00.000Z"));
  await NodeFS.writeFile(NodePath.join(dir, "2.txt"), record("ended command", "completed", now));
  await NodeFS.writeFile(NodePath.join(dir, "3" + child.pid + ".txt"), record("npm run dev", "running", now));
  onDelta({ update: { type: "tool-call-completed", callId: "call-dev", toolCall } });
  return child;
}

function makeAgentHandle(agentId, localStore, opts) {
  let turnNumber = 0;
  let backgroundChild;
  let startInFlight = false;
  return {
    agentId,
    close: () => {},
    [Symbol.asyncDispose]: async () => {},
    getUsage: async () => ({
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost: { rawCostCents: 5, chargedCents: 4 },
      runs: [
        {
          runId: "usage-ref-" + agentId + "-1",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          cost: { rawCostCents: 5, chargedCents: 4 },
        },
      ],
    }),
    summarize: async () => {
      const runId = "run-summary-" + (++runCounter);
      return {
        id: runId,
        async *stream() {
          yield { type: "summary", summary: "Compacted summary" };
        },
        wait: async () => ({ id: runId, status: "finished", result: "Compacted summary" }),
        cancel: async () => {},
      };
    },
    send: async (message, sendOpts) => {
      const text = typeof message === "string" ? message : message.text;
      if (startInFlight) throw new Error("Agent already has an active run.");
      if (text === "RUN_LOG") {
        return {
          id: "run-log",
          async *stream() {},
          wait: async () => ({ status: "finished", result: hangingRuns.join(",") }),
          cancel: async () => {},
        };
      }
      if (text.startsWith("HANG")) {
        hangingRuns.push("started " + text);
        if (text === "HANG_START") await new Promise((resolve) => setTimeout(resolve, 150));
        let cancelled;
        const ended = new Promise((resolve) => { cancelled = resolve; });
        return {
          id: "run-" + text,
          async *stream() {},
          wait: async () => {
            await ended;
            return { status: "cancelled" };
          },
          cancel: async () => { hangingRuns.push("cancelled " + text); cancelled(); },
        };
      }
      if (text === "SLOW_START") {
        startInFlight = true;
        await new Promise((resolve) => setTimeout(resolve, 150));
        let cancelled;
        const ended = new Promise((resolve) => { cancelled = resolve; });
        return {
          id: "run-slow",
          async *stream() {},
          wait: async () => {
            await ended;
            startInFlight = false;
            return { status: "cancelled" };
          },
          cancel: async () => cancelled(),
        };
      }
      if (text === "BACKGROUND") backgroundChild = await runInBackground(opts.local.cwd, sendOpts.onDelta);
      if (text === "END_BACKGROUND") backgroundChild.stdin.end();
      if (text.startsWith("APPROVAL")) {
        const controller = new AbortController();
        const request = text === "APPROVAL_FUTURE"
          ? { kind: "future", scope: "project" }
          : { kind: "write", path: "a.txt", isNewFile: true, diff: "é".repeat(65536) };
        const ask = () => opts.local.onToolApproval(request, { signal: controller.signal });
        const early = text === "APPROVAL_EARLY" || text === "APPROVAL_FUTURE" ? ask() : null;
        if (text === "APPROVAL_FUTURE") controller.abort();
        return {
          id: "approval-" + (++runCounter),
          async *stream() {},
          wait: async () => {
            const result = text === "APPROVAL_FLAGS" ? {
              autoReview: opts.local.autoReview, sandboxEnabled: opts.local.sandboxOptions.enabled,
              handler: typeof opts.local.onToolApproval === "function",
              elicitation: typeof opts.local.onMcpElicitation === "function",
            } : await (early ?? ask());
            return { status: "finished", result: JSON.stringify(result) };
          },
          cancel: async () => controller.abort(),
        };
      }
      if (text === "IS_WARM") {
        return {
          id: "warm-" + (++runCounter),
          async *stream() {},
          wait: async () => ({
            status: "finished",
            result: String(warmedWorkspaces.has(workspaceKey(opts))),
          }),
          cancel: async () => {},
        };
      }
      if (text === "TRIGGER_BENIGN_REJECTION") {
        const err = new Error("write after end");
        err.name = "WriteIterableClosedError";
        Promise.reject(err);
      }
      if (text === "CRASH_WORKER") {
        setTimeout(() => process.exit(42), 10);
        return {
          id: "run-crash",
          async *stream() {
            await new Promise(() => {});
          },
          wait: () => new Promise(() => {}),
          cancel: async () => {},
        };
      }
      if (text === "DIRECT_RATE_LIMIT") {
        throw new RateLimitError("Usage limit reached for this billing cycle.", {
          code: "PRO_USER_USAGE_LIMIT",
          retryAfterMs: 45_000,
          rateLimit: { limit: 100, remaining: 0, reset: 1_900_000_000 },
        });
      }
      if (text === "STREAM_RATE_LIMIT") {
        const runId = "run-rate-limit-" + (++runCounter);
        return {
          id: runId,
          requestId: "req-" + runId,
          async *stream() {
            throw new RateLimitError("You have hit your Cursor usage limit.", {
              code: "PRO_USER_USAGE_LIMIT",
              retryAfterMs: 90_000,
              rateLimit: { limit: 500, remaining: 0, reset: 1_900_000_600 },
            });
          },
          wait: async () => ({
            id: runId,
            status: "error",
            model: { id: "grok-code-fast-1" },
            error: {
              message: "You have hit your Cursor usage limit.",
              code: "RATE_LIMITED",
              rateLimit: { remaining: 0 },
            },
          }),
          cancel: async () => {},
        };
      }
      const runId = "run-" + (++runCounter);
      turnNumber += 1;
      const agentDoc = await localStore.agents.get({ agentId });
      const startCheckpointRef = agentDoc?.latestCheckpoint ?? null;
      const nextCheckpoint = { schemaVersion: 1, rootBlobId: "blob-" + runId };
      await localStore.checkpoints.create({
        agentId,
        blobId: nextCheckpoint.rootBlobId,
        data: new Uint8Array([1, 2, 3, turnNumber]),
      });
      await localStore.runs.create({
        run: {
          runId,
          agentId,
          turnNumber,
          status: "finished",
          usageRef: "usage-ref-" + agentId + "-" + turnNumber,
          startCheckpointRef,
          latestCheckpointRef: nextCheckpoint,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
      await localStore.agents.update({
        agent: {
          ...agentDoc,
          latestCheckpoint: nextCheckpoint,
          updatedAt: Date.now(),
        },
      });

      if (text.startsWith("ELICIT")) {
        const ask = () => opts.local.onMcpElicitation({
          serverName: "calendar", toolCallId: "call", toolName: "list", mode: "url",
          elicitationId: "server-id", host: "example.org", url: "https://example.org/login", message: "Sign in",
        });
        const early = text === "ELICIT_LATE" ? null : ask();
        if (text === "ELICIT_APPROVAL") {
          void opts.local.onToolApproval({ kind: "read", path: "notes" }, { signal: new AbortController().signal });
        }
        return {
          id: runId,
          async *stream() {},
          wait: async () => ({
            status: "finished",
            result: text === "ELICIT_COMPLETE" ? "done" : JSON.stringify(await (early ?? ask())),
          }),
          cancel: async () => { await early; },
        };
      }
      const reply =
        "echo:" +
        text +
        "|prewarms=" +
        prewarmCount +
        "|mcp=" +
        Object.keys(sendOpts?.mcpServers ?? {}).join(",");
      sendOpts?.onDelta?.({ update: { type: "text-delta", text: reply } });
      return {
        id: runId,
        requestId: "req-" + runId,
        steer: async (steerText) => (steerText === "too-late" ? "revert_to_followup" : "complete_delivered"),
        async *stream() {
          yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
        },
        wait: async () => ({
          id: runId,
          status: "finished",
          model: { id: "grok-code-fast-1" },
          result: reply,
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
        cancel: async () => {},
      };
    },
  };
}
`;

function makeStubRuntime(
  sdkEntryPath: string,
  version: string = CURSOR_SDK_PINNED_VERSION,
): CursorSdkManagedRuntime {
  const release =
    managedNodeReleaseFor(process.platform, process.arch) ??
    managedNodeReleaseFor("darwin", "arm64")!;
  const installed: CursorSdkInstalled = {
    version,
    releaseId: "0123456789abcdef",
    payloadDir: NodePath.dirname(sdkEntryPath),
    sdkEntryPath,
    node: {
      version: process.versions.node,
      releaseId: "fedcba9876543210",
      node: process.execPath,
      npmCli: "/unused/npm-cli.js",
      binDir: NodePath.dirname(process.execPath),
    },
    nodeRelease: release,
  };
  return {
    installed: Effect.succeed(version),
    install: () => Effect.succeed(version),
    acquire: Effect.succeed(installed),
    prune: Effect.void,
    remove: Effect.void,
  };
}

describe("CursorSdkWorkerClient (real Node worker + per-agent store)", () => {
  it.each(["1.5.4", "1.6.0"])(
    "routes approvals using the worker's installed SDK %s",
    async (version) => {
      const tmp = await makeTempDir("cursor-worker-approval-");
      const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
      await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeCursorSdkWorkerClient({
              stateDir: tmp,
              instanceId: "cursor",
              isDefaultInstance: true,
              apiEndpoint: "",
              environment: {},
              instanceEnvApiKey: "test-key",
              runtime: makeStubRuntime(sdkEntry, version),
            });
            const events = yield* client.subscribeEvents;
            const next = PubSub.take(events).pipe(Effect.timeout("3 seconds"));
            const sessionKey = "thread";
            const params = {
              sessionKey,
              cwd: tmp,
              model: { id: "default" },
              mode: "agent" as const,
              autoReview: false,
              sandboxEnabled: false,
              toolApprovalEnabled: true,
            };
            const { agentId } = yield* client.request("agent.create", params);
            const send = (text: string) => client.request("agent.send", { sessionKey, text });
            yield* send("APPROVAL_FLAGS");
            const flags = yield* next;
            if (flags.type !== "run.completed") throw new Error(flags.type);
            expect(JSON.parse(flags.result!)).toEqual({
              handler: version === "1.6.0",
              elicitation: version === "1.6.0",
              autoReview: version === "1.5.4",
              sandboxEnabled: version === "1.5.4" && process.platform !== "win32",
            });
            if (version === "1.5.4") return;
            // Both callbacks fire before send returns. The unknown operation must
            // still reach the adapter and its abort must follow the same run id.
            const future = yield* send("APPROVAL_FUTURE");
            const opened = yield* next;
            if (opened.type !== "run.approval_request") throw new Error(opened.type);
            expect(opened).toMatchObject({
              runId: future.runId,
              request: { kind: "unknown", original: { kind: "future", scope: "project" } },
            });
            expect(yield* next).toMatchObject({
              type: "run.approval_aborted",
              runId: future.runId,
              approvalId: opened.approvalId,
            });
            expect(yield* next).toMatchObject({ type: "run.completed", runId: future.runId });
            for (const action of ["accept", "abort", "close"]) {
              if (action === "abort") {
                expect(yield* client.request("agent.resume", { ...params, agentId })).toMatchObject(
                  { resumed: true },
                );
              }
              const { runId } = yield* send(action === "accept" ? "APPROVAL_EARLY" : "APPROVAL");
              const request = yield* next;
              if (request.type !== "run.approval_request" || request.request.kind !== "write")
                throw new Error(request.type);
              expect(request).toMatchObject({ sessionKey, runId });
              expect(Buffer.byteLength(request.request.diff)).toBeLessThanOrEqual(65536);
              expect(request.request.diff.endsWith("…")).toBe(true);
              const { approvalId } = request;
              const respond = (key: string) =>
                client.request("agent.approval.respond", {
                  sessionKey: key,
                  approvalId,
                  decision: { kind: "approved" },
                });
              expect(yield* respond("wrong-session")).toEqual({ resolved: false });
              if (action === "accept") {
                expect(yield* respond(sessionKey)).toEqual({ resolved: true });
              } else {
                if (action === "abort") yield* client.request("agent.cancel", { sessionKey });
                else yield* client.request("agent.close", { sessionKey });
                expect(yield* next).toEqual({
                  type: "run.approval_aborted",
                  sessionKey,
                  runId,
                  approvalId,
                });
              }
              expect(yield* respond(sessionKey)).toEqual({ resolved: false });
              expect(yield* next).toMatchObject({
                type: "run.completed",
                runId,
                result: JSON.stringify(
                  action === "accept"
                    ? { kind: "approved" }
                    : { kind: "rejected", reason: "Run cancelled." },
                ),
              });
            }
          }),
        ),
      );
    },
  );

  it("routes URL prompts without tool approvals and cancels outstanding callbacks", async () => {
    const tmp = await makeTempDir("cursor-worker-url-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeCursorSdkWorkerClient({
            stateDir: tmp,
            instanceId: "cursor",
            isDefaultInstance: true,
            apiEndpoint: "",
            environment: {},
            instanceEnvApiKey: "test-key",
            runtime: makeStubRuntime(sdkEntry, "1.6.0"),
          });
          const events = yield* client.subscribeEvents;
          const next = PubSub.take(events).pipe(Effect.timeout("3 seconds"));
          const sessionKey = "thread";
          const params = {
            sessionKey,
            cwd: tmp,
            model: { id: "default" },
            mode: "agent" as const,
            autoReview: false,
            sandboxEnabled: false,
          };
          const { agentId } = yield* client.request("agent.create", params);
          for (const action of [
            "accept",
            "decline",
            "cancel",
            "complete",
            "interrupt",
            "rewind",
            "approval",
            "close",
            "shutdown",
          ] as const) {
            if (action === "decline" || action === "approval" || action === "shutdown") {
              expect(
                yield* client.request("agent.resume", {
                  ...params,
                  agentId,
                  toolApprovalEnabled: action === "approval",
                }),
              ).toMatchObject({
                resumed: true,
              });
            }
            const text =
              action === "complete"
                ? "ELICIT_COMPLETE"
                : action === "decline"
                  ? "ELICIT_LATE"
                  : action === "approval"
                    ? "ELICIT_APPROVAL"
                    : "ELICIT";
            const { runId } = yield* client.request("agent.send", { sessionKey, text });
            const opened = yield* next;
            if (opened.type !== "run.elicitation_request") throw new Error(opened.type);
            expect(opened).toMatchObject({
              sessionKey,
              runId,
              request: {
                mode: "url",
                elicitationId: "server-id",
                url: "https://example.org/login",
                serverName: "calendar",
              },
            });
            const { elicitationRequestId } = opened;
            const respond = (key: string, answer: "accept" | "decline" | "cancel") =>
              client.request("agent.elicitation.respond", {
                sessionKey: key,
                elicitationRequestId,
                response: { action: answer },
              });
            if (action === "accept" || action === "decline" || action === "cancel") {
              expect(yield* respond("other", action)).toEqual({ resolved: false });
              expect(yield* respond(sessionKey, action)).toEqual({ resolved: true });
            } else {
              switch (action) {
                case "complete":
                  expect(yield* next).toMatchObject({
                    type: "run.completed",
                    runId,
                    result: "done",
                  });
                  break;
                case "approval": {
                  const approval = yield* next;
                  if (approval.type !== "run.approval_request") throw new Error(approval.type);
                  yield* client.request("agent.approval.respond", {
                    sessionKey,
                    approvalId: approval.approvalId,
                    decision: { kind: "rejected", reason: "Cancelled by user.", interrupt: true },
                  });
                  break;
                }
                case "interrupt":
                  yield* client.request("agent.cancel", { sessionKey });
                  break;
                case "rewind":
                  expect(
                    yield* client.request("agent.rewind", {
                      sessionKey,
                      agentId,
                      targetRunId: runId,
                      startWaitMs: 5_000,
                    }),
                  ).toMatchObject({ rolledBack: true });
                  break;
                case "close":
                  yield* client.request("agent.close", { sessionKey });
                  break;
                case "shutdown":
                  yield* client.request("shutdown", {});
                  break;
              }
              expect(yield* next).toEqual({
                type: "run.elicitation_aborted",
                sessionKey,
                runId,
                elicitationRequestId,
              });
            }
            if (action !== "shutdown")
              expect(yield* respond(sessionKey, "accept")).toEqual({ resolved: false });
            if (action !== "complete")
              expect(yield* next).toMatchObject({
                type: "run.completed",
                runId,
                result: JSON.stringify({
                  action: action === "accept" || action === "decline" ? action : "cancel",
                }),
              });
          }
        }),
      ),
    );
  });

  it.each([true, false])(
    "strips credentials before loading the SDK (default instance: %s)",
    async (isDefaultInstance) => {
      const tmp = await makeTempDir("cursor-worker-env-");
      const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
      const environment = {
        CURSOR_API_KEY: "cursor-key",
        CURSOR_API_KEY_FILE: "/unused/key",
        CURSOR_SERVICE_ACCOUNT_KEY: "service-key",
        GROK_BUILD_API_KEY: "grok-key",
      };
      await NodeFS.writeFile(
        sdkEntry,
        `
      for (const key of ${JSON.stringify(Object.keys(environment))}) {
        if (key in process.env) throw new Error("Worker leaked " + key);
      }
      ${FAKE_SDK_MODULE}
    `,
      );

      const status = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* makeCursorSdkWorkerClient({
              stateDir: tmp,
              instanceId: isDefaultInstance ? "cursor" : "work",
              isDefaultInstance,
              apiEndpoint: "",
              environment,
              runtime: makeStubRuntime(sdkEntry),
            });
            return yield* client.request("auth.status", {});
          }),
        ),
      );
      expect(status).toEqual({
        authenticated: isDefaultInstance,
        source: isDefaultInstance ? "processEnv" : "none",
      });
    },
  );

  const withWorker = <A, E>(
    prefix: string,
    use: (context: {
      readonly client: CursorSdkWorkerClientShape;
      readonly create: (sessionKey: string) => Effect.Effect<unknown, CursorSdkWorkerError>;
      readonly next: <T extends CursorSdkWorkerEvent["type"]>(
        type: T,
      ) => Effect.Effect<Extract<CursorSdkWorkerEvent, { type: T }>, Cause.TimeoutError>;
    }) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const tmp = yield* Effect.promise(() => makeTempDir(prefix));
      const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
      yield* Effect.promise(() => NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE));
      const client = yield* makeCursorSdkWorkerClient({
        stateDir: tmp,
        instanceId: "cursor",
        isDefaultInstance: true,
        apiEndpoint: "",
        environment: { CURSOR_DATA_DIR: NodePath.join(tmp, "cursor-data") },
        instanceEnvApiKey: "test-key",
        runtime: makeStubRuntime(sdkEntry),
      });
      const events = yield* client.subscribeEvents;
      return yield* use({
        client,
        create: (sessionKey) =>
          client.request("agent.create", {
            sessionKey,
            cwd: tmp,
            model: { id: "default" },
            mode: "agent",
            autoReview: false,
            sandboxEnabled: false,
          }),
        next: <T extends CursorSdkWorkerEvent["type"]>(type: T) =>
          Effect.gen(function* () {
            while (true) {
              const event = yield* PubSub.take(events);
              if (event.type === type) return event as Extract<CursorSdkWorkerEvent, { type: T }>;
            }
          }).pipe(Effect.timeout("10 seconds")),
      });
    }).pipe(Effect.scoped, Effect.runPromise);

  it("lists a command left running under the chat that started it, and stops only that one", () =>
    withWorker("cursor-worker-background-", ({ client, create, next }) =>
      Effect.gen(function* () {
        const started = new Map<string, string>();
        for (const sessionKey of ["ends", "stopped"]) {
          yield* create(sessionKey);
          yield* client.request("agent.send", { sessionKey, text: "BACKGROUND" });
          const event = yield* next("background.started");
          expect(event).toMatchObject({
            sessionKey,
            command: "npm run dev",
            toolCallId: "call-dev",
          });
          started.set(sessionKey, event.taskId);
          yield* next("run.completed");
        }
        const stop = (sessionKey: string, taskId: string) =>
          client.request("agent.background.stop", { sessionKey, taskId });
        const [ends, stopped] = [started.get("ends")!, started.get("stopped")!];
        expect(yield* stop("ends", stopped)).toEqual({ stopping: false });

        expect(yield* stop("stopped", stopped)).toEqual({ stopping: true });
        expect(yield* next("background.ended")).toMatchObject({
          sessionKey: "stopped",
          taskId: stopped,
          status: "stopped",
        });
        yield* client.request("agent.send", { sessionKey: "ends", text: "END_BACKGROUND" });
        expect(yield* next("background.ended")).toMatchObject({
          sessionKey: "ends",
          taskId: ends,
          status: "completed",
        });
      }),
    ));

  it("ends a stopped start at once and keeps the next message clear of it", () =>
    withWorker("cursor-worker-stop-start-", ({ client, create, next }) =>
      Effect.gen(function* () {
        const sessionKey = "thread";
        yield* create(sessionKey);
        const start = yield* client
          .request("agent.send", { sessionKey, text: "SLOW_START" })
          .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
        yield* client.request("ping", {});
        expect(yield* client.request("agent.cancel", { sessionKey })).toEqual({ cancelled: true });
        expect(yield* Fiber.join(start)).toMatchObject({ code: "start_cancelled" });

        // The SDK is still starting the first message, and refuses a second one until it is done.
        // A rewind that cannot wait that long fails now: done later, it would erase newer messages.
        expect(
          yield* client
            .request("agent.rewind", {
              sessionKey,
              agentId: "agent",
              targetRunId: "run",
              startWaitMs: 1,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ code: "start_pending" });
        const { runId } = yield* client.request("agent.send", { sessionKey, text: "hello" });
        expect(yield* next("run.completed")).toMatchObject({
          runId,
          status: "finished",
          result: expect.stringContaining("echo:hello"),
        });
      }),
    ));

  it("ends a generation nobody waits for, and nothing else in the shared worker", () =>
    withWorker("cursor-worker-textgen-cancel-", ({ client }) =>
      Effect.gen(function* () {
        const generate = (prompt: string, timeout?: Duration.Input) =>
          client.request(
            "textgen.run",
            { prompt, model: { id: "default" } },
            timeout === undefined ? {} : { timeout },
          );
        const other = yield* generate("HANG_OTHER").pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        const logged = (entry: string) =>
          generate("RUN_LOG").pipe(
            Effect.repeat({
              until: ({ text }) => text.split(",").includes(entry),
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
          );

        // The worker is up, so what follows gets as far as a run.
        yield* logged("started HANG_OTHER");

        // One that times out, and one stopped while the SDK is still starting it.
        expect(yield* generate("HANG_TIMEOUT", "1 second").pipe(Effect.flip)).toMatchObject({
          code: "timeout",
        });
        yield* logged("cancelled HANG_TIMEOUT");
        const stopped = yield* generate("HANG_START").pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* logged("started HANG_START");
        yield* Fiber.interrupt(stopped);
        const { text } = yield* logged("cancelled HANG_START");
        expect(text).not.toContain("cancelled HANG_OTHER");
        expect(other.pollUnsafe()).toBeUndefined();
      }),
    ));

  it("ends the old worker's sessions and requests when it restarts for another version", () =>
    withWorker("cursor-worker-restart-", ({ client, create, next }) =>
      Effect.gen(function* () {
        yield* create("thread");
        const waiting = yield* client
          .request("agent.send", { sessionKey: "thread", text: "SLOW_START" })
          .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
        yield* client.request("ping", {});
        yield* client.restart;
        expect(yield* next("worker.exited")).toMatchObject({ planned: true });
        expect(yield* Fiber.join(waiting)).toMatchObject({ code: "worker_exited" });
        yield* create("thread");
        yield* client.request("agent.send", { sessionKey: "thread", text: "hello" });
        expect(yield* next("run.completed")).toMatchObject({ status: "finished" });
      }),
    ));

  it("starts a session on the workspace that was warmed for it", async () => {
    const tmp = await makeTempDir("cursor-worker-warm-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE);
    const workspace = {
      cwd: tmp,
      autoReview: false,
      sandboxEnabled: false,
      hostMcpBridgeUrls: ["mcp", "mcp/room", "mcp/pages", "mcp/commands"].map(
        (path) => `http://127.0.0.1:9999/${path}`,
      ),
    };
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeCursorSdkWorkerClient({
            stateDir: tmp,
            instanceId: "cursor",
            isDefaultInstance: true,
            apiEndpoint: "",
            environment: {},
            instanceEnvApiKey: "test-key",
            runtime: makeStubRuntime(sdkEntry),
          });
          const events = yield* client.subscribeEvents;
          yield* client.request("workspace.prewarm", workspace);
          yield* client.request("agent.create", {
            ...workspace,
            sessionKey: "thread",
            model: { id: "default" },
            mode: "agent",
          });
          yield* client.request("agent.send", { sessionKey: "thread", text: "IS_WARM" });
          const done = yield* PubSub.take(events).pipe(Effect.timeout("3 seconds"));
          return done.type === "run.completed" ? done.result : done.type;
        }),
      ),
    );
    expect(result).toBe("true");
  });

  it("survives SDK stdout noise and benign rejections, streams deltas, rewinds checkpoints, and cleans up disk state", async () => {
    const tmp = await makeTempDir("cursor-worker-test-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      expect(await Effect.runPromise(client.isRunning)).toBe(false);
      expect(await Effect.runPromise(client.pid)).toBeUndefined();

      const pong = await Effect.runPromise(client.request("ping", {}));
      expect(pong).toEqual({ ok: true, sdkVersion: CURSOR_SDK_PINNED_VERSION });
      expect(await Effect.runPromise(client.isRunning)).toBe(true);
      expect(typeof (await Effect.runPromise(client.pid))).toBe("number");

      // Prewarm cache hit test
      const pw1 = await Effect.runPromise(
        client.request("workspace.prewarm", {
          cwd: tmp,
          autoReview: true,
          sandboxEnabled: true,
          hostMcpBridgeUrls: ["http://127.0.0.1:9999/mcp"],
        }),
      );
      expect(pw1).toEqual({ warmed: true, cacheHit: false });
      const pw2 = await Effect.runPromise(
        client.request("workspace.prewarm", {
          cwd: tmp,
          autoReview: true,
          sandboxEnabled: true,
          hostMcpBridgeUrls: ["http://127.0.0.1:9999/mcp"],
        }),
      );
      expect(pw2).toEqual({ warmed: true, cacheHit: true });
      const released = await Effect.runPromise(client.request("workspace.release", { cwd: tmp }));
      expect(released).toEqual({ released: 1 });
      const pw3 = await Effect.runPromise(
        client.request("workspace.prewarm", {
          cwd: tmp,
          autoReview: true,
          sandboxEnabled: true,
          hostMcpBridgeUrls: ["http://127.0.0.1:9999/mcp"],
        }),
      );
      expect(pw3).toEqual({ warmed: true, cacheHit: false });

      // Collect worker events while running 2 turns + benign rejection
      const received: Array<CursorSdkWorkerEvent> = [];
      const sub = await Effect.runPromise(
        client.subscribeEvents.pipe(Effect.provideService(Scope.Scope, scope)),
      );
      await Effect.runPromise(
        Stream.fromSubscription(sub).pipe(
          Stream.runForEach((ev) => Effect.sync(() => void received.push(ev))),
          Effect.forkIn(scope),
        ),
      );

      const { agentId } = await Effect.runPromise(
        client.request("agent.create", {
          sessionKey: "thread-1",
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );

      const r1 = await Effect.runPromise(
        client.request("agent.send", {
          sessionKey: "thread-1",
          text: "first turn",
          mcpServers: { threadlines_browser: { type: "http", url: "http://127.0.0.1:9999/mcp" } },
        }),
      );
      const r2 = await Effect.runPromise(
        client.request("agent.send", {
          sessionKey: "thread-1",
          text: "TRIGGER_BENIGN_REJECTION",
        }),
      );

      // Wait briefly for both run.completed events
      await Effect.runPromise(Effect.sleep(Duration.millis(80)));
      const completed = received.filter((e) => e.type === "run.completed");
      expect(completed.length).toBeGreaterThanOrEqual(2);
      expect(
        received.some(
          (e) =>
            e.type === "run.delta" &&
            e.update.type === "text-delta" &&
            String(e.update.text).includes("mcp=threadlines_browser"),
        ),
      ).toBe(true);

      // Verify per-agent store created agent.json + runs.json + blobs on disk
      const agentDir = NodePath.join(
        tmp,
        "provider-sessions",
        "cursor",
        "cursor",
        encodeURIComponent(agentId),
      );
      const beforeAgent = JSON.parse(
        await NodeFS.readFile(NodePath.join(agentDir, "agent.json"), "utf8"),
      );
      expect(beforeAgent.latestCheckpoint?.rootBlobId).toBe(`blob-${r2.runId}`);

      // Rewind to r2 -> restores latestCheckpoint to r1's checkpoint and removes r2 from runs.json!
      const rewind = await Effect.runPromise(
        client.request("agent.rewind", {
          sessionKey: "thread-1",
          agentId,
          targetRunId: r2.runId,
          startWaitMs: 5_000,
        }),
      );
      expect(rewind).toEqual({ rolledBack: true, clearedAll: false });
      const afterAgent = JSON.parse(
        await NodeFS.readFile(NodePath.join(agentDir, "agent.json"), "utf8"),
      );
      expect(afterAgent.latestCheckpoint?.rootBlobId).toBe(`blob-${r1.runId}`);
      const afterRuns = JSON.parse(
        await NodeFS.readFile(NodePath.join(agentDir, "runs.json"), "utf8"),
      );
      expect(afterRuns.map((r: { runId: string }) => r.runId)).toEqual([r1.runId]);

      // Throwaway textgen runs on ephemeral store without creating a folder in sessionsDir
      const textGen = await Effect.runPromise(
        client.request("textgen.run", { prompt: "Write a title", model: { id: "default" } }),
      );
      expect(textGen.text).toContain("echo:Write a title");

      // Re-resume and close with deleteFromStore: true -> deletes agentDir from disk
      const resumed = await Effect.runPromise(
        client.request("agent.resume", {
          sessionKey: "thread-1",
          agentId,
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );
      expect(resumed).toEqual({
        resumed: true,
        agentId,
        sdkVersion: CURSOR_SDK_PINNED_VERSION,
      });
      await Effect.runPromise(
        client.request("agent.close", { sessionKey: "thread-1", deleteFromStore: true }),
      );
      await expect(NodeFS.stat(agentDir)).rejects.toThrow();

      // Unexpected worker crash emits worker.exited and transparently respawns on next request
      await Effect.runPromise(
        client.request("agent.create", {
          sessionKey: "thread-crash",
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );
      await Effect.runPromise(
        client.request("agent.send", { sessionKey: "thread-crash", text: "CRASH_WORKER" }),
      );
      await Effect.runPromise(Effect.sleep(Duration.millis(120)));
      expect(received.some((e) => e.type === "worker.exited")).toBe(true);
      expect(await Effect.runPromise(client.isRunning)).toBe(false);

      // Next request respawns seamlessly
      const respawned = await Effect.runPromise(client.request("ping", {}));
      expect(respawned).toEqual({ ok: true, sdkVersion: CURSOR_SDK_PINNED_VERSION });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("refuses to send a stored credential to a different API endpoint after endpoint change", async () => {
    const tmp = await makeTempDir("cursor-worker-endpoint-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");
    const authDir = NodePath.join(tmp, "provider-auth", "cursor", "cursor");
    await NodeFS.mkdir(authDir, { recursive: true });
    await NodeFS.writeFile(
      NodePath.join(authDir, "auth.json"),
      JSON.stringify({
        version: 1,
        apiKey: "endpoint-a-secret",
        backendUrl: "https://endpoint-a.example.com",
        email: "a@example.com",
        createdAtMs: Date.now(),
      }),
    );

    const scope = await Effect.runPromise(Scope.make());
    try {
      const clientB = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: false,
          apiEndpoint: "https://endpoint-b.example.com",
          environment: {},
          runtime: makeStubRuntime(sdkEntry),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );
      const statusB = await Effect.runPromise(
        clientB.request("auth.status", { fetchIdentity: true }),
      );
      expect(statusB.authenticated).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("preserves RateLimitError metadata across RPC and stream failures and resolves agent.usage before and after close", async () => {
    const tmp = await makeTempDir("cursor-worker-usage-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      const received: Array<CursorSdkWorkerEvent> = [];
      const sub = await Effect.runPromise(
        client.subscribeEvents.pipe(Effect.provideService(Scope.Scope, scope)),
      );
      await Effect.runPromise(
        Stream.fromSubscription(sub).pipe(
          Stream.runForEach((ev) => Effect.sync(() => void received.push(ev))),
          Effect.forkIn(scope),
        ),
      );

      const { agentId } = await Effect.runPromise(
        client.request("agent.create", {
          sessionKey: "thread-usage",
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );

      const okRun = await Effect.runPromise(
        client.request("agent.send", { sessionKey: "thread-usage", text: "normal turn" }),
      );
      await Effect.runPromise(Effect.sleep(Duration.millis(80)));
      const okCompleted = received.find(
        (ev): ev is Extract<CursorSdkWorkerEvent, { type: "run.completed" }> =>
          ev.type === "run.completed" && ev.runId === okRun.runId,
      );
      expect(okCompleted?.modelId).toBe("grok-code-fast-1");

      // Active session uses agent.getUsage() and returns local runs.json usageRef
      const liveUsage = await Effect.runPromise(
        client.request("agent.usage", {
          sessionKey: "thread-usage",
          agentId,
          runId: okRun.runId,
        }),
      );
      expect(liveUsage.cost).toEqual({ rawCostCents: 5, chargedCents: 4 });
      expect(liveUsage.runUsageRef).toBe(`usage-ref-${agentId}-1`);
      expect(liveUsage.runs[0]?.runId).toBe(`usage-ref-${agentId}-1`);

      // Stream RateLimitError metadata survives a plain RunError from run.wait()
      const limitedRun = await Effect.runPromise(
        client.request("agent.send", { sessionKey: "thread-usage", text: "STREAM_RATE_LIMIT" }),
      );
      await Effect.runPromise(Effect.sleep(Duration.millis(80)));
      const limitedCompleted = received.find(
        (ev): ev is Extract<CursorSdkWorkerEvent, { type: "run.completed" }> =>
          ev.type === "run.completed" && ev.runId === limitedRun.runId,
      );
      expect(limitedCompleted?.status).toBe("error");
      expect(limitedCompleted?.modelId).toBe("grok-code-fast-1");
      expect(limitedCompleted?.error).toMatchObject({
        name: "RateLimitError",
        status: 429,
        code: "PRO_USER_USAGE_LIMIT",
        retryAfterMs: 90_000,
        rateLimit: { limit: 500, remaining: 0, reset: 1_900_000_600 },
      });

      // Direct RPC RateLimitError preserves retryAfterMs and rateLimit on CursorSdkWorkerError
      const directExit = await Effect.runPromiseExit(
        client.request("agent.send", { sessionKey: "thread-usage", text: "DIRECT_RATE_LIMIT" }),
      );
      expect(Exit.isFailure(directExit)).toBe(true);
      if (Exit.isFailure(directExit)) {
        const failure = directExit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure && "error" in failure ? failure.error : undefined).toMatchObject({
          status: 429,
          code: "PRO_USER_USAGE_LIMIT",
          retryAfterMs: 45_000,
          rateLimit: { limit: 100, remaining: 0, reset: 1_900_000_000 },
        });
      }

      // textgen.run preserves RateLimitError metadata when run.wait() returns error
      const textGenRateLimitExit = await Effect.runPromiseExit(
        client.request("textgen.run", { prompt: "STREAM_RATE_LIMIT", model: { id: "default" } }),
      );
      expect(Exit.isFailure(textGenRateLimitExit)).toBe(true);
      if (Exit.isFailure(textGenRateLimitExit)) {
        const failure = textGenRateLimitExit.cause.reasons.find((r) => r._tag === "Fail");
        expect(failure && "error" in failure ? failure.error : undefined).toMatchObject({
          status: 429,
          code: "PRO_USER_USAGE_LIMIT",
          retryAfterMs: 90_000,
          rateLimit: { limit: 500, remaining: 0, reset: 1_900_000_600 },
        });
      }

      // After closing the session, agent.usage falls back to static Agent.getUsage(agentId)
      await Effect.runPromise(
        client.request("agent.close", { sessionKey: "thread-usage", deleteFromStore: false }),
      );
      const closedUsage = await Effect.runPromise(
        client.request("agent.usage", {
          sessionKey: "thread-usage",
          agentId,
          runId: okRun.runId,
        }),
      );
      expect(closedUsage.cost).toEqual({ rawCostCents: 12, chargedCents: 10 });
      expect(closedUsage.runUsageRef).toBe(`usage-ref-${agentId}-1`);
      expect(closedUsage.runs[0]?.runId).toBe(`usage-ref-static-${agentId}`);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("stops a probe-only worker right after withProbe and seamlessly respawns for real work", async () => {
    const tmp = await makeTempDir("cursor-worker-probe-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
          idleTtl: Duration.seconds(30),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      const received: Array<CursorSdkWorkerEvent> = [];
      const sub = await Effect.runPromise(
        client.subscribeEvents.pipe(Effect.provideService(Scope.Scope, scope)),
      );
      await Effect.runPromise(
        Stream.fromSubscription(sub).pipe(
          Stream.runForEach((ev) => Effect.sync(() => void received.push(ev))),
          Effect.forkIn(scope),
        ),
      );

      let pidDuringProbe: number | undefined;
      const probeResult = await Effect.runPromise(
        client.withProbe(
          Effect.gen(function* () {
            const auth = yield* client.request(
              "auth.status",
              { fetchIdentity: true },
              { keepWarm: false },
            );
            const pidAfterAuth = yield* client.pid;
            const models = yield* client.request("models.list", {}, { keepWarm: false });
            const pidAfterModels = yield* client.pid;
            expect(pidAfterAuth).toBeDefined();
            expect(pidAfterModels).toBe(pidAfterAuth);
            pidDuringProbe = pidAfterAuth;
            return { auth, models };
          }),
        ),
      );
      expect(probeResult.auth.authenticated).toBe(true);
      expect(probeResult.models.models.length).toBeGreaterThan(0);
      expect(pidDuringProbe).toBeDefined();

      // Worker shut down immediately after probe finished, with no error exit event.
      expect(await Effect.runPromise(client.isRunning)).toBe(false);
      expect(await Effect.runPromise(client.pid)).toBeUndefined();
      expect(received.some((ev) => ev.type === "worker.exited")).toBe(false);

      // Subsequent warm-up / session request respawns cleanly and stays warm.
      const prewarm = await Effect.runPromise(
        client.request("workspace.prewarm", {
          cwd: tmp,
          autoReview: true,
          sandboxEnabled: true,
        }),
      );
      expect(prewarm.warmed).toBe(true);
      expect(await Effect.runPromise(client.isRunning)).toBe(true);
      expect(await Effect.runPromise(client.pid)).not.toBe(pidDuringProbe);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("idles out a warmed worker after idleTtl, respects active leases, preserves deadline across probes, and resumes cleanly", async () => {
    const tmp = await makeTempDir("cursor-worker-idle-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
          idleTtl: Duration.millis(220),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      const received: Array<CursorSdkWorkerEvent> = [];
      const sub = await Effect.runPromise(
        client.subscribeEvents.pipe(Effect.provideService(Scope.Scope, scope)),
      );
      await Effect.runPromise(
        Stream.fromSubscription(sub).pipe(
          Stream.runForEach((ev) => Effect.sync(() => void received.push(ev))),
          Effect.forkIn(scope),
        ),
      );

      // 1. Active lease holds the worker alive past idleTtl.
      const sessionScope = await Effect.runPromise(Scope.make());
      await Effect.runPromise(client.lease.pipe(Effect.provideService(Scope.Scope, sessionScope)));
      const { agentId } = await Effect.runPromise(
        client.request("agent.create", {
          sessionKey: "thread-idle",
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );
      const leasedPid = await Effect.runPromise(client.pid);
      await Effect.runPromise(Effect.sleep(Duration.millis(320)));
      expect(await Effect.runPromise(client.isRunning)).toBe(true);
      expect(await Effect.runPromise(client.pid)).toBe(leasedPid);

      // 2. Closing the session lease starts the idle countdown; a probe mid-cooldown
      // must NOT extend the deadline.
      await Effect.runPromise(
        client.request("agent.close", { sessionKey: "thread-idle", deleteFromStore: false }),
      );
      await Effect.runPromise(Scope.close(sessionScope, Exit.void));
      expect(await Effect.runPromise(client.isRunning)).toBe(true);

      await Effect.runPromise(Effect.sleep(Duration.millis(110)));
      await Effect.runPromise(
        client.withProbe(client.request("auth.status", {}, { keepWarm: false })),
      );
      expect(await Effect.runPromise(client.pid)).toBe(leasedPid);

      // Wait for the remaining ~110ms + grace (still well under a fresh 220ms reset).
      await Effect.runPromise(Effect.sleep(Duration.millis(180)));
      expect(await Effect.runPromise(client.isRunning)).toBe(false);
      expect(await Effect.runPromise(client.pid)).toBeUndefined();
      expect(received.some((ev) => ev.type === "worker.exited")).toBe(false);

      // 3. Returning to the thread later transparently respawns and resumes from disk.
      const resumed = await Effect.runPromise(
        client.request("agent.resume", {
          sessionKey: "thread-idle",
          agentId,
          cwd: tmp,
          model: { id: "default" },
          mode: "agent",
          autoReview: true,
          sandboxEnabled: true,
        }),
      );
      expect(resumed).toEqual({
        resumed: true,
        agentId,
        sdkVersion: CURSOR_SDK_PINNED_VERSION,
      });
      expect(await Effect.runPromise(client.isRunning)).toBe(true);
      expect(await Effect.runPromise(client.pid)).not.toBe(leasedPid);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("promotes a probe-started worker to warm if a keep-warm request arrives during the probe", async () => {
    const tmp = await makeTempDir("cursor-worker-promote-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
          idleTtl: Duration.millis(220),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      await Effect.runPromise(
        client.withProbe(
          Effect.gen(function* () {
            yield* client.request("auth.status", {}, { keepWarm: false });
            // Simulate user focusing composer (warmUpStandby) while boot probe is running.
            yield* client.request("ping", {});
          }),
        ),
      );

      // Must stay warm after withProbe finishes, then idle out after idleTtl.
      expect(await Effect.runPromise(client.isRunning)).toBe(true);
      await Effect.runPromise(Effect.sleep(Duration.millis(320)));
      expect(await Effect.runPromise(client.isRunning)).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("anchors idle cooldown when the last work lease releases even if a background probe overlaps", async () => {
    const tmp = await makeTempDir("cursor-worker-overlap-");
    const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
    await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await Effect.runPromise(
        makeCursorSdkWorkerClient({
          stateDir: tmp,
          instanceId: "cursor",
          isDefaultInstance: true,
          apiEndpoint: "",
          environment: {},
          instanceEnvApiKey: "test-key",
          runtime: makeStubRuntime(sdkEntry),
          idleTtl: Duration.millis(180),
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      );

      // Boot worker under a real session lease, then start an overlapping probe.
      const sessionScope = await Effect.runPromise(Scope.make());
      await Effect.runPromise(client.lease.pipe(Effect.provideService(Scope.Scope, sessionScope)));
      await Effect.runPromise(client.request("ping", {}));

      // Overlap a probe that outlives the session lease by more than idleTtl.
      await Effect.runPromise(
        client.withProbe(
          Effect.gen(function* () {
            yield* Scope.close(sessionScope, Exit.void);
            yield* Effect.sleep(Duration.millis(220));
            // Still alive while the probe itself is in flight.
            expect(yield* client.isRunning).toBe(true);
          }),
        ),
      );

      // Because idleTtl already elapsed while the probe was running, the worker
      // shuts down immediately when the probe finishes instead of starting a new 180ms timer.
      expect(await Effect.runPromise(client.isRunning)).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  // On Windows, libuv's uv_fs_close intentionally no-ops fd <= 2, so a child cannot
  // break its inherited stdin pipe via closeSync(0) while staying alive.
  it.skipIf(process.platform === "win32")(
    "handles worker stdin EPIPE cleanly during shutdown and in-flight requests",
    async () => {
      const tmp = await makeTempDir("cursor-worker-stdin-epipe-");
      const sdkEntry = NodePath.join(tmp, "fake-sdk.mjs");
      await NodeFS.writeFile(sdkEntry, FAKE_SDK_MODULE, "utf8");

      // Minimal worker that closes fd 0 before replying to the first ping, then
      // stays alive briefly so the parent's next write hits EPIPE before any
      // child exit event can arrive.
      const workerScriptPath = NodePath.join(tmp, "close-stdin-worker.mjs");
      await NodeFS.writeFile(
        workerScriptPath,
        `
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let handled = false;
rl.on("line", (line) => {
  if (handled) return;
  handled = true;
  const req = JSON.parse(line);
  rl.close();
  process.stdin.destroy();
  fs.closeSync(0);
  process.stdout.write(
    JSON.stringify({
      type: "response",
      id: req.id,
      ok: true,
      result: { ok: true, sdkVersion: "test" },
    }) + "\\n",
  );
  setTimeout(() => process.exit(0), 10_000);
});
`,
        "utf8",
      );

      // 1. Closing the client scope while the worker's stdin is already closed
      // must not emit an unhandled EPIPE error from stopWorker.
      const shutdownScope = await Effect.runPromise(Scope.make());
      try {
        const client = await Effect.runPromise(
          makeCursorSdkWorkerClient({
            stateDir: tmp,
            instanceId: "cursor",
            isDefaultInstance: true,
            apiEndpoint: "",
            environment: {},
            instanceEnvApiKey: "test-key",
            runtime: makeStubRuntime(sdkEntry),
            materializeWorker: async () => workerScriptPath,
          }).pipe(Effect.provideService(Scope.Scope, shutdownScope)),
        );
        expect(await Effect.runPromise(client.request("ping", {}))).toEqual({
          ok: true,
          sdkVersion: "test",
        });
      } finally {
        await Effect.runPromise(Scope.close(shutdownScope, Exit.void));
      }
      // Flush the next poll turn so any async EPIPE from stopWorker's write settles.
      await new Promise((resolve) => setImmediate(resolve));

      // 2. Sending a request after the worker closes stdin must fail with a
      // retryable worker_exited error instead of crashing or timing out.
      const requestScope = await Effect.runPromise(Scope.make());
      try {
        const client = await Effect.runPromise(
          makeCursorSdkWorkerClient({
            stateDir: tmp,
            instanceId: "cursor",
            isDefaultInstance: true,
            apiEndpoint: "",
            environment: {},
            instanceEnvApiKey: "test-key",
            runtime: makeStubRuntime(sdkEntry),
            materializeWorker: async () => workerScriptPath,
          }).pipe(Effect.provideService(Scope.Scope, requestScope)),
        );
        expect(await Effect.runPromise(client.request("ping", {}))).toEqual({
          ok: true,
          sdkVersion: "test",
        });
        const workerPid = await Effect.runPromise(client.pid);
        expect(workerPid).toBeDefined();

        const failedExit = await Effect.runPromiseExit(
          client.request("ping", {}, { timeout: Duration.seconds(5) }),
        );
        expect(Exit.isFailure(failedExit)).toBe(true);
        if (Exit.isFailure(failedExit)) {
          const failure = failedExit.cause.reasons.find((r) => r._tag === "Fail");
          expect(failure && "error" in failure ? failure.error : undefined).toMatchObject({
            _tag: "CursorSdkWorkerError",
            code: "worker_exited",
            isRetryable: true,
          });
        }
        expect(await Effect.runPromise(client.isRunning)).toBe(false);

        // Verify the unreachable worker process actually exited instead of
        // lingering until its 10s self-exit timer.
        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (err) {
            return (err as NodeJS.ErrnoException).code !== "ESRCH";
          }
        };
        const deadline = Date.now() + 2_000;
        while (isAlive(workerPid!) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(isAlive(workerPid!)).toBe(false);
      } finally {
        await Effect.runPromise(Scope.close(requestScope, Exit.void));
      }
    },
  );
});

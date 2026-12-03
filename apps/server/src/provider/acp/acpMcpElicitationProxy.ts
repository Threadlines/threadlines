/**
 * Stdio JSON-RPC proxy that handles MCP elicitations (`elicitation/create` and
 * MCP 2026-07-28 SEP-2322 `resultType: "input_required"` multi round-trips) on
 * behalf of ACP agents whose bridge cannot forward MCP elicitations to the ACP
 * client (notably Antigravity `agy acp` 1.5, which converts MCP elicitations
 * into plain allow/deny permission prompts and fails with empty JSON content).
 *
 * When a Threadlines session elicitation endpoint is configured via env, the
 * proxy forwards elicitation requests to Threadlines' loopback
 * `POST /mcp/elicitation` route using the session's bearer credential (kept out
 * of argv and stripped before spawning the upstream MCP server) so the user
 * sees Threadlines' interactive confirmation/form card in the composer. When no
 * interactive endpoint is available, the proxy strips `elicitation` from
 * `initialize` and `server/discover` client capabilities and declines any
 * unsolicited elicitation with valid MCP JSON.
 *
 * @module provider/acp/acpMcpElicitationProxy
 */
import type * as EffectAcpSchema from "effect-acp/schema";

import { planCliSpawn } from "../../cliSpawn.ts";
import type { StdioMcpServer } from "./acpMcpStdioBridge.ts";

/** Loopback URL of Threadlines' session-scoped MCP elicitation endpoint. */
export const ACP_MCP_ELICITATION_URL_ENV = "THREADLINES_MCP_ELICITATION_URL";
/** Session bearer credential (`Bearer <token>`), passed via env and stripped from the upstream child. */
export const ACP_MCP_ELICITATION_AUTH_ENV = "THREADLINES_MCP_ELICITATION_AUTH";
/** Display name of the MCP server shown in the elicitation card. */
export const ACP_MCP_ELICITATION_SERVER_NAME_ENV = "THREADLINES_MCP_SERVER_NAME";
/** Upstream stdio MCP command to spawn. */
export const ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV = "THREADLINES_MCP_UPSTREAM_COMMAND";
/** JSON-encoded array of arguments for the upstream stdio MCP command. */
export const ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV = "THREADLINES_MCP_UPSTREAM_ARGS";
/** Set to `"1"` when the upstream command requires shell execution (e.g. non-npm Windows `.cmd`). */
export const ACP_MCP_ELICITATION_UPSTREAM_SHELL_ENV = "THREADLINES_MCP_UPSTREAM_SHELL";
/** JSON-encoded environment overrides applied only to the upstream MCP child (never the proxy). */
export const ACP_MCP_ELICITATION_UPSTREAM_ENV_ENV = "THREADLINES_MCP_UPSTREAM_ENV";

export interface McpElicitationBridgeConfig {
  readonly url: string;
  readonly authorization: string;
}

const PROXY_INTERNAL_ENV_KEYS = [
  ACP_MCP_ELICITATION_URL_ENV,
  ACP_MCP_ELICITATION_AUTH_ENV,
  ACP_MCP_ELICITATION_SERVER_NAME_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_SHELL_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_ENV_ENV,
] as const;

/**
 * Self-contained Node script spawned between `agy acp` and a stdio MCP server
 * (such as `npx -y mcp-remote <url>`).
 */
export const ACP_MCP_ELICITATION_PROXY_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const http = require("node:http");',
  'const https = require("node:https");',
  'const readline = require("node:readline");',
  `const upstreamCommand = process.env[${JSON.stringify(ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV)}];`,
  `if (!upstreamCommand) { process.stderr.write("Missing ${ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV}\\n"); process.exit(1); }`,
  "let upstreamArgs = [];",
  `const rawArgs = process.env[${JSON.stringify(ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV)}];`,
  "if (rawArgs) {",
  "  try {",
  "    const parsedArgs = JSON.parse(rawArgs);",
  "    if (Array.isArray(parsedArgs)) upstreamArgs = parsedArgs.map(String);",
  "  } catch {}",
  "}",
  "let upstreamEnv = {};",
  `const rawUpstreamEnv = process.env[${JSON.stringify(ACP_MCP_ELICITATION_UPSTREAM_ENV_ENV)}];`,
  "if (rawUpstreamEnv) {",
  "  try {",
  "    const parsedEnv = JSON.parse(rawUpstreamEnv);",
  '    if (parsedEnv && typeof parsedEnv === "object" && !Array.isArray(parsedEnv)) {',
  '      for (const [k, v] of Object.entries(parsedEnv)) if (typeof v === "string") upstreamEnv[k] = v;',
  "    }",
  "  } catch {}",
  "}",
  `const upstreamShell = process.env[${JSON.stringify(ACP_MCP_ELICITATION_UPSTREAM_SHELL_ENV)}] === "1";`,
  `const serverName = process.env[${JSON.stringify(ACP_MCP_ELICITATION_SERVER_NAME_ENV)}] || "MCP server";`,
  `const elicitationUrl = process.env[${JSON.stringify(ACP_MCP_ELICITATION_URL_ENV)}] || "";`,
  `const elicitationAuth = process.env[${JSON.stringify(ACP_MCP_ELICITATION_AUTH_ENV)}] || "";`,
  "const childEnv = { ...process.env };",
  `for (const key of ${JSON.stringify(PROXY_INTERNAL_ENV_KEYS)}) delete childEnv[key];`,
  "delete childEnv.ELECTRON_RUN_AS_NODE;",
  "Object.assign(childEnv, upstreamEnv);",
  "const child = spawn(upstreamCommand, upstreamArgs, {",
  '  stdio: ["pipe", "pipe", "pipe"],',
  "  env: childEnv,",
  "  shell: upstreamShell,",
  "  windowsHide: true,",
  "});",
  "child.stderr.pipe(process.stderr);",
  "const MAX_ROUNDS = 10;",
  "let retrySeq = 0;",
  "const pendingClientRequests = new Map();",
  "const retryIdToState = new Map();",
  "const pendingServerRequests = new Map();",
  "const activeControllers = new Set();",
  "let closing = false;",
  'const writeToClient = (text) => { if (!process.stdout.destroyed) process.stdout.write(text + "\\n"); };',
  'const writeToUpstream = (text) => { if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(text + "\\n"); };',
  'process.stdout.on("error", () => process.exit(0));',
  'child.stdin.on("error", () => {});',
  "const abortAll = () => {",
  "  for (const ac of activeControllers) ac.abort();",
  "  activeControllers.clear();",
  "};",
  "const normalizeElicitationResult = (raw) => {",
  '  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { action: "cancel" };',
  '  if (raw.action === "decline") return { action: "decline" };',
  '  if (raw.action === "accept") {',
  '    if (raw.content && typeof raw.content === "object" && !Array.isArray(raw.content)) {',
  '      return { action: "accept", content: raw.content };',
  "    }",
  '    return { action: "accept" };',
  "  }",
  '  return { action: "cancel" };',
  "};",
  "const postJsonNoTimeout = (urlString, headers, bodyText, signal) =>",
  "  new Promise((resolve, reject) => {",
  '    if (signal && signal.aborted) { reject(new Error("aborted")); return; }',
  "    const parsedUrl = new URL(urlString);",
  '    const transport = parsedUrl.protocol === "https:" ? https : http;',
  "    const req = transport.request(",
  "      parsedUrl,",
  "      {",
  '        method: "POST",',
  "        headers: {",
  "          ...headers,",
  '          "content-length": Buffer.byteLength(bodyText),',
  "        },",
  "        timeout: 0,",
  "        signal,",
  "      },",
  "      (res) => {",
  "        const chunks = [];",
  '        res.on("data", (chunk) => chunks.push(chunk));',
  '        res.on("end", () => {',
  "          const status = res.statusCode || 0;",
  "          if (status < 200 || status >= 300) { resolve(null); return; }",
  "          try {",
  '            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));',
  "          } catch {",
  "            resolve(null);",
  "          }",
  "        });",
  '        res.on("error", reject);',
  "      },",
  "    );",
  "    req.setTimeout(0);",
  '    req.on("error", reject);',
  "    req.end(bodyText);",
  "  });",
  "const requestElicitation = async (params, parentController) => {",
  '  if (!elicitationUrl) return { action: "decline" };',
  '  if (!params || typeof params !== "object" || typeof params.message !== "string") {',
  '    return { action: "decline" };',
  "  }",
  "  const ac = new AbortController();",
  "  activeControllers.add(ac);",
  "  const onParentAbort = () => ac.abort();",
  "  if (parentController) {",
  "    if (parentController.signal.aborted) ac.abort();",
  '    else parentController.signal.addEventListener("abort", onParentAbort, { once: true });',
  "  }",
  "  try {",
  '    const headers = { "content-type": "application/json", accept: "application/json" };',
  "    if (elicitationAuth) headers.authorization = elicitationAuth;",
  "    const body = await postJsonNoTimeout(",
  "      elicitationUrl,",
  "      headers,",
  "      JSON.stringify({ serverName, params }),",
  "      ac.signal,",
  "    );",
  '    if (!body) return { action: "cancel" };',
  "    return normalizeElicitationResult(body);",
  "  } catch {",
  '    return { action: "cancel" };',
  "  } finally {",
  "    activeControllers.delete(ac);",
  '    if (parentController) parentController.signal.removeEventListener("abort", onParentAbort);',
  "  }",
  "};",
  "const stripElicitationCapability = (msg) => {",
  '  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return msg;',
  '  if (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)) return msg;',
  "  let nextParams = msg.params;",
  '  if (msg.method === "initialize") {',
  "    const caps = nextParams.capabilities;",
  '    if (caps && typeof caps === "object" && !Array.isArray(caps) && "elicitation" in caps) {',
  "      const { elicitation: _dropped, ...restCaps } = caps;",
  "      nextParams = { ...nextParams, capabilities: restCaps };",
  "    }",
  "  }",
  "  const meta = nextParams._meta;",
  '  const metaCaps = meta && typeof meta === "object" && !Array.isArray(meta) ? meta["io.modelcontextprotocol/clientCapabilities"] : undefined;',
  '  if (metaCaps && typeof metaCaps === "object" && !Array.isArray(metaCaps) && "elicitation" in metaCaps) {',
  "    const { elicitation: _dropped, ...restCaps } = metaCaps;",
  '    nextParams = { ...nextParams, _meta: { ...meta, "io.modelcontextprotocol/clientCapabilities": restCaps } };',
  "  }",
  "  return nextParams === msg.params ? msg : { ...msg, params: nextParams };",
  "};",
  "const isElicitationInputRequired = (result) => {",
  '  if (!result || typeof result !== "object" || Array.isArray(result)) return false;',
  '  if (result.resultType !== "input_required") return false;',
  "  const reqs = result.inputRequests;",
  '  if (!reqs || typeof reqs !== "object" || Array.isArray(reqs)) return false;',
  "  const entries = Object.entries(reqs);",
  "  if (entries.length === 0) return false;",
  '  return entries.every(([, req]) => req && typeof req === "object" && req.method === "elicitation/create");',
  "};",
  "const handleClientLine = (line) => {",
  "  let parsed;",
  "  try { parsed = JSON.parse(line); } catch { writeToUpstream(line); return; }",
  '  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { writeToUpstream(line); return; }',
  "  const outbound = elicitationUrl ? parsed : stripElicitationCapability(parsed);",
  '  if (outbound.method === "notifications/cancelled" && outbound.params && typeof outbound.params === "object" && outbound.params.requestId !== undefined) {',
  "    const cancelKey = JSON.stringify(outbound.params.requestId);",
  "    const state = pendingClientRequests.get(cancelKey);",
  "    if (state) {",
  "      state.cancelled = true;",
  "      state.controller.abort();",
  "      pendingClientRequests.delete(state.idKey);",
  "      if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  "      if (state.activeRetryId !== undefined) {",
  "        writeToUpstream(JSON.stringify({ ...outbound, params: { ...outbound.params, requestId: state.activeRetryId } }));",
  "        return;",
  "      }",
  "    }",
  "    writeToUpstream(outbound === parsed ? line : JSON.stringify(outbound));",
  "    return;",
  "  }",
  '  if (outbound.id !== undefined && typeof outbound.method === "string") {',
  "    const idKey = JSON.stringify(outbound.id);",
  "    pendingClientRequests.set(idKey, {",
  "      id: outbound.id,",
  "      idKey,",
  "      method: outbound.method,",
  "      params: outbound.params,",
  "      rounds: 0,",
  "      activeRetryId: undefined,",
  "      activeRetryIdKey: undefined,",
  "      cancelled: false,",
  "      controller: new AbortController(),",
  "    });",
  "  }",
  "  writeToUpstream(outbound === parsed ? line : JSON.stringify(outbound));",
  "};",
  "const handleServerElicitationRequest = async (msg) => {",
  "  const idKey = JSON.stringify(msg.id);",
  "  const controller = new AbortController();",
  "  pendingServerRequests.set(idKey, controller);",
  "  try {",
  "    const result = await requestElicitation(msg.params, controller);",
  "    if (closing || controller.signal.aborted) return;",
  '    writeToUpstream(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));',
  "  } finally {",
  "    if (pendingServerRequests.get(idKey) === controller) pendingServerRequests.delete(idKey);",
  "  }",
  "};",
  "const handleInputRequiredResponse = async (state, result) => {",
  "  if (state.rounds >= MAX_ROUNDS) {",
  "    pendingClientRequests.delete(state.idKey);",
  "    if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  '    writeToClient(JSON.stringify({ jsonrpc: "2.0", id: state.id, error: { code: -32000, message: "MCP server exceeded maximum elicitation rounds." } }));',
  "    return;",
  "  }",
  "  state.rounds += 1;",
  "  const inputResponses = {};",
  "  for (const [key, req] of Object.entries(result.inputRequests)) {",
  "    if (state.cancelled || closing) {",
  "      pendingClientRequests.delete(state.idKey);",
  "      if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  "      return;",
  "    }",
  "    inputResponses[key] = await requestElicitation(req.params, state.controller);",
  "  }",
  "  if (state.cancelled || closing) {",
  "    pendingClientRequests.delete(state.idKey);",
  "    if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  "    return;",
  "  }",
  "  const retryId = `tl-elicit-retry-${++retrySeq}`;",
  "  const retryIdKey = JSON.stringify(retryId);",
  "  if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  "  state.activeRetryId = retryId;",
  "  state.activeRetryIdKey = retryIdKey;",
  "  retryIdToState.set(retryIdKey, state);",
  '  const baseParams = state.params && typeof state.params === "object" && !Array.isArray(state.params) ? state.params : {};',
  "  const retryParams = {",
  "    ...baseParams,",
  "    inputResponses,",
  "    ...(result.requestState !== undefined ? { requestState: result.requestState } : {}),",
  "  };",
  '  writeToUpstream(JSON.stringify({ jsonrpc: "2.0", id: retryId, method: state.method, params: retryParams }));',
  "};",
  "const handleUpstreamLine = (line) => {",
  "  let parsed;",
  "  try { parsed = JSON.parse(line); } catch { writeToClient(line); return; }",
  '  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { writeToClient(line); return; }',
  '  if (parsed.method === "notifications/cancelled" && parsed.params && typeof parsed.params === "object" && parsed.params.requestId !== undefined) {',
  "    const cancelKey = JSON.stringify(parsed.params.requestId);",
  "    const controller = pendingServerRequests.get(cancelKey);",
  "    if (controller) {",
  "      pendingServerRequests.delete(cancelKey);",
  "      controller.abort();",
  "      return;",
  "    }",
  "  }",
  '  if (parsed.method === "elicitation/create" && parsed.id !== undefined) {',
  "    void handleServerElicitationRequest(parsed);",
  "    return;",
  "  }",
  "  if (parsed.id !== undefined && parsed.method === undefined) {",
  "    const idKey = JSON.stringify(parsed.id);",
  "    const state = retryIdToState.get(idKey) || pendingClientRequests.get(idKey);",
  "    if (state) {",
  "      if (isElicitationInputRequired(parsed.result)) {",
  "        void handleInputRequiredResponse(state, parsed.result);",
  "        return;",
  "      }",
  "      pendingClientRequests.delete(state.idKey);",
  "      if (state.activeRetryIdKey) retryIdToState.delete(state.activeRetryIdKey);",
  "      if (parsed.id !== state.id) {",
  "        writeToClient(JSON.stringify({ ...parsed, id: state.id }));",
  "        return;",
  "      }",
  '    } else if (typeof parsed.id === "string" && parsed.id.startsWith("tl-elicit-retry-")) {',
  "      return;",
  "    }",
  "  }",
  "  writeToClient(line);",
  "};",
  "const clientRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
  'clientRl.on("line", (line) => { const trimmed = line.trim(); if (trimmed) handleClientLine(trimmed); });',
  'clientRl.on("close", () => {',
  "  closing = true;",
  "  abortAll();",
  "  try { child.stdin.end(); } catch {}",
  "  const killTimer = setTimeout(() => { try { child.kill(); } catch {} }, 1500);",
  "  killTimer.unref?.();",
  "});",
  "const upstreamRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });",
  'upstreamRl.on("line", (line) => { const trimmed = line.trim(); if (trimmed) handleUpstreamLine(trimmed); });',
  'child.on("error", (err) => {',
  "  abortAll();",
  "  process.stderr.write(`MCP elicitation proxy failed to start ${upstreamCommand}: ${err && err.message ? err.message : String(err)}\\n`);",
  "  for (const state of pendingClientRequests.values()) {",
  '    writeToClient(JSON.stringify({ jsonrpc: "2.0", id: state.id, error: { code: -32000, message: `Failed to start MCP server: ${err && err.message ? err.message : String(err)}` } }));',
  "  }",
  "  pendingClientRequests.clear();",
  "  retryIdToState.clear();",
  "  process.exit(1);",
  "});",
  'child.on("close", (code) => {',
  "  closing = true;",
  "  abortAll();",
  "  process.exit(code ?? 0);",
  "});",
].join("\n");

function buildProxyEnvRecord(input: {
  readonly serverName: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly bridge?: McpElicitationBridgeConfig | undefined;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly isElectron?: boolean | undefined;
}): Record<string, string> {
  const spawnPlan = planCliSpawn(
    input.command,
    input.args,
    { ...(input.runtimeEnv ?? process.env), ...input.env },
    input.platform ? { platform: input.platform } : undefined,
  );
  const env: Record<string, string> = {
    [ACP_MCP_ELICITATION_SERVER_NAME_ENV]: input.serverName,
    [ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV]: spawnPlan.command,
    [ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV]: JSON.stringify(spawnPlan.args),
  };
  if (Object.keys(input.env).length > 0) {
    env[ACP_MCP_ELICITATION_UPSTREAM_ENV_ENV] = JSON.stringify(input.env);
  }
  if (spawnPlan.options.shell) {
    env[ACP_MCP_ELICITATION_UPSTREAM_SHELL_ENV] = "1";
  }
  if (input.bridge) {
    env[ACP_MCP_ELICITATION_URL_ENV] = input.bridge.url;
    env[ACP_MCP_ELICITATION_AUTH_ENV] = input.bridge.authorization;
  }
  if (input.isElectron ?? Boolean(process.versions.electron)) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return env;
}

/**
 * Wraps an ACP `StdioMcpServer` entry so elicitation requests are handled by
 * `ACP_MCP_ELICITATION_PROXY_SCRIPT` instead of reaching `agy acp`.
 */
export function wrapStdioMcpServerWithElicitationProxy(
  server: StdioMcpServer,
  options?: {
    readonly bridge?: McpElicitationBridgeConfig | undefined;
    readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
    readonly nodePath?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly isElectron?: boolean | undefined;
  },
): StdioMcpServer {
  const envRecord: Record<string, string> = {};
  for (const entry of server.env) {
    envRecord[entry.name] = entry.value;
  }
  const proxyEnv = buildProxyEnvRecord({
    serverName: server.name,
    command: server.command,
    args: server.args,
    env: envRecord,
    bridge: options?.bridge,
    runtimeEnv: options?.runtimeEnv,
    platform: options?.platform,
    isElectron: options?.isElectron,
  });
  return {
    name: server.name,
    command: options?.nodePath ?? process.execPath,
    args: ["-e", ACP_MCP_ELICITATION_PROXY_SCRIPT],
    env: Object.entries(proxyEnv).map(([name, value]) => ({ name, value })),
  };
}

/**
 * Wraps a raw stdio entry from Antigravity's ephemeral overlay `config/mcp_config.json`
 * (`command` + `args` + optional `env` / `cwd` / policy fields) with
 * `ACP_MCP_ELICITATION_PROXY_SCRIPT`. Non-stdio (`serverUrl` / `url`) and
 * disabled entries are returned unchanged.
 */
export function wrapAntigravityMcpConfigEntryWithElicitationProxy(input: {
  readonly serverName: string;
  readonly entry: Record<string, unknown>;
  readonly bridge?: McpElicitationBridgeConfig | undefined;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
  readonly nodePath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly isElectron?: boolean | undefined;
}): Record<string, unknown> {
  if (input.entry.disabled === true) return input.entry;
  const command = typeof input.entry.command === "string" ? input.entry.command.trim() : "";
  if (!command) return input.entry;
  const args = Array.isArray(input.entry.args)
    ? input.entry.args.filter((value): value is string => typeof value === "string")
    : [];
  const rawEnv =
    typeof input.entry.env === "object" &&
    input.entry.env !== null &&
    !Array.isArray(input.entry.env)
      ? (input.entry.env as Record<string, unknown>)
      : {};
  const envRecord: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value === "string") envRecord[key] = value;
  }
  const proxyEnv = buildProxyEnvRecord({
    serverName: input.serverName,
    command,
    args,
    env: envRecord,
    bridge: input.bridge,
    runtimeEnv: input.runtimeEnv,
    platform: input.platform,
    isElectron: input.isElectron,
  });
  return {
    ...input.entry,
    command: input.nodePath ?? process.execPath,
    args: ["-e", ACP_MCP_ELICITATION_PROXY_SCRIPT],
    env: proxyEnv,
  };
}

export function isStdioMcpServer(server: EffectAcpSchema.McpServer): server is StdioMcpServer {
  return !("type" in server);
}

/**
 * Attaches (or replaces) the session's elicitation bridge credentials on a
 * stdio MCP server already wrapped by `wrapStdioMcpServerWithElicitationProxy`.
 * Keeps initial preloaded server resolution deterministic for standby
 * fingerprinting while still wiring the session bearer token before spawn.
 */
export function attachElicitationBridgeToStdioServer(
  server: EffectAcpSchema.McpServer,
  bridge: McpElicitationBridgeConfig | undefined,
): EffectAcpSchema.McpServer {
  if (!bridge || !isStdioMcpServer(server)) return server;
  if (!server.env.some((entry) => entry.name === ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV)) {
    return server;
  }
  const filtered = server.env.filter(
    (entry) =>
      entry.name !== ACP_MCP_ELICITATION_URL_ENV && entry.name !== ACP_MCP_ELICITATION_AUTH_ENV,
  );
  return {
    ...server,
    env: [
      ...filtered,
      { name: ACP_MCP_ELICITATION_URL_ENV, value: bridge.url },
      { name: ACP_MCP_ELICITATION_AUTH_ENV, value: bridge.authorization },
    ],
  };
}

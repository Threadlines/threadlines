/**
 * OpenCodeRules — the permission rules Threadlines puts on OpenCode sessions.
 *
 * OpenCode merges an agent's rules with the session's, and the last matching
 * rule wins. So the session ruleset is built in layers:
 *
 *   1. what the runtime mode asks about (Supervised asks for shell and edits;
 *      Auto-accept edits for shell, and the adapter then answers for commands
 *      that only look around, OpenCodeReadOnlyShell and, on Windows,
 *      OpenCodeReadOnlyPowerShell);
 *   2. the Threadlines tool servers: every one denied, then this thread's own
 *      allowed. A deny whose resource is `*` also hides the tool, so each
 *      session sees only its own browser and room tools even though OpenCode
 *      registers tool servers per directory, not per session;
 *   3. the agent's restrictions again, last, so neither layer above softens a
 *      deny the user configured (`rm *: deny` stays a deny, and so does a
 *      deny of Threadlines' own tools). A deny's later exceptions come along
 *      (the plan agent denies edits but allows its plan files), never looser
 *      than the mode: an exception the mode would ask about still asks;
 *   4. in the modes that accept edits, a question before git's own folder, where
 *      git commands that only look around run without one;
 *   5. a deny of OpenCode's tools for changing other sessions, which nothing
 *      may override.
 *
 * Full access adds no mode rules: the adapter approves whatever OpenCode would
 * ask, which keeps the user's own denies intact. Nothing here ever saves an
 * "always" grant; OpenCode stores those for the whole project.
 *
 * @module provider/opencode/OpenCodeRules
 */
import { createHash } from "node:crypto";

import type { RuntimeMode } from "@threadlines/contracts";

export interface OpenCodeRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

const BROWSER_SERVER_PREFIX = "threadlines_b_";
const ROOM_SERVER_PREFIX = "threadlines_r_";
const PAGES_SERVER_PREFIX = "threadlines_p_";
const COMMANDS_SERVER_PREFIX = "threadlines_c_";
const DEVICE_SERVER_PREFIX = "threadlines_d_";
const COMPUTER_SERVER_PREFIX = "threadlines_k_";

/**
 * OpenCode's own tools that start or change sessions other than the caller's.
 * They run without asking and take any session id on the server, so an agent
 * could write into another thread, or start one nobody sees and whose asks
 * nobody answers. OpenCode checks only the tool's name, so its uses on the
 * caller's own session go too. A deny on `*` hides the tool, in Code Mode as
 * well. Subagents use a different tool and keep working.
 */
export const OPENCODE_SESSION_TOOL_DENIES: ReadonlyArray<OpenCodeRule> = [
  "opencode_session_create",
  "opencode_session_prompt",
  "opencode_session_interrupt",
  "opencode_session_move",
  "opencode_session_rename",
].map((action) => ({ action, resource: "*", effect: "deny" }));

/** Short, stable, tool-name-safe key for one thread's tool servers. */
export function openCodeThreadToolKey(threadKey: string): string {
  return createHash("sha256").update(threadKey).digest("hex").slice(0, 10);
}

export function openCodeBrowserServerName(toolKey: string): string {
  return `${BROWSER_SERVER_PREFIX}${toolKey}`;
}

export function openCodeRoomServerName(toolKey: string): string {
  return `${ROOM_SERVER_PREFIX}${toolKey}`;
}

export function openCodePagesServerName(toolKey: string): string {
  return `${PAGES_SERVER_PREFIX}${toolKey}`;
}

export function openCodeCommandsServerName(toolKey: string): string {
  return `${COMMANDS_SERVER_PREFIX}${toolKey}`;
}

export function openCodeDeviceServerName(toolKey: string): string {
  return `${DEVICE_SERVER_PREFIX}${toolKey}`;
}

export function openCodeComputerServerName(toolKey: string): string {
  return `${COMPUTER_SERVER_PREFIX}${toolKey}`;
}

/**
 * OpenCode's own wildcard: `*` is any run of characters, `?` any one, and a
 * last ` *` is optional (`ls *` matches `ls`). The input may be a pattern
 * too, so `?` never stands for its `*`, which is more than one character. In
 * a `literal` input, a real command or path, a `*` is a character like any.
 */
function wildcardMatch(
  input: string,
  pattern: string,
  options: { readonly literal?: boolean; readonly ignoreCase?: boolean } = {},
): boolean {
  const escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, options.literal ? "." : "[^*]")
    .replace(/ \.\*$/, "( .*)?");
  return new RegExp(`^${escaped}$`, options.ignoreCase ? "si" : "s").test(
    input.replaceAll("\\", "/"),
  );
}

/** Whether a pattern matches everything a resource does, itself a pattern or not. */
function covers(pattern: string, resource: string): boolean {
  return (
    wildcardMatch(resource, pattern) &&
    (!resource.endsWith(" *") || wildcardMatch(resource.slice(0, -2), pattern))
  );
}

/** Actions whose resources are file paths, which macOS and Windows match in any case. */
const PATH_ACTIONS: ReadonlySet<string> = new Set(["external_directory", "read", "edit"]);

/** What a set of rules says about one request: the last match wins, and no match asks. */
export function openCodeRuleEffect(
  rules: ReadonlyArray<OpenCodeRule>,
  action: string,
  resource: string,
  platform: NodeJS.Platform = process.platform,
): OpenCodeRule["effect"] {
  const ignoreCase = PATH_ACTIONS.has(action) && (platform === "darwin" || platform === "win32");
  return (
    rules.findLast(
      (rule) =>
        wildcardMatch(action, rule.action) &&
        wildcardMatch(resource, rule.resource, { literal: true, ignoreCase }),
    )?.effect ?? "ask"
  );
}

/** The patterns that match, between them, exactly what both of these do. */
function patternsInBoth(left: string, right: string): ReadonlyArray<string> {
  if (left === "" || right === "") return /^\**$/.test(left + right) ? [""] : [];
  const [a, b] = [left[0]!, right[0]!];
  const [afterA, afterB] = [left.slice(1), right.slice(1)];
  const then = (first: string, nextLeft: string, nextRight: string) =>
    patternsInBoth(nextLeft, nextRight).map((rest) =>
      first === "*" && rest.startsWith("*") ? rest : first + rest,
    );
  // A `*` either ends here or takes in what the other pattern has next.
  if (a === "*") return [...then(b === "*" ? "*" : "", afterA, right), ...then(b, left, afterB)];
  if (b === "*") return [...then("", left, afterB), ...then(a, afterA, right)];
  if (a === "?" || a === b) return then(b, afterA, afterB);
  return b === "?" ? then(a, afterA, afterB) : [];
}

/** Git's own folder; in a worktree, the file that points at it. */
const GIT_FOLDER = [".git", ".git/*", "*/.git", "*/.git/*"];

/**
 * Git's config and hooks name programs git runs, so an edit there is not just
 * an edit: a mode that accepts edits still asks about those, also when the
 * agent's own rules allow every edit. What the agent denies there stays denied.
 * Each of its rules is cut down to git's folder, so no other file is touched.
 */
function gitFolderRules(agentRules: ReadonlyArray<OpenCodeRule>): ReadonlyArray<OpenCodeRule> {
  const everything: OpenCodeRule = { action: "edit", resource: "*", effect: "ask" };
  const rules = [
    everything,
    ...agentRules.filter((rule) => wildcardMatch("edit", rule.action)),
  ].flatMap(({ resource, effect }) => {
    const pattern = resource.replaceAll("\\", "/").replace(/\*+/g, "*");
    // OpenCode's closing ` *` may match nothing.
    const patterns = pattern.endsWith(" *") ? [pattern, pattern.slice(0, -2)] : [pattern];
    return patterns.flatMap((one) =>
      GIT_FOLDER.flatMap((folder) => patternsInBoth(one, folder)).map((inside): OpenCodeRule => ({
        action: "edit",
        resource: inside,
        effect: effect === "deny" ? "deny" : "ask",
      })),
    );
  });
  // The last match wins, so of two rules for one pattern only the last counts.
  const last = new Map(rules.map((rule, index) => [rule.resource, index]));
  return rules.filter((rule, index) => last.get(rule.resource) === index);
}

function actionsOverlap(left: string, right: string): boolean {
  return wildcardMatch(left, right) || wildcardMatch(right, left);
}

function modeRules(runtimeMode: RuntimeMode): ReadonlyArray<OpenCodeRule> {
  switch (runtimeMode) {
    case "approval-required":
      return [
        { action: "shell", resource: "*", effect: "ask" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "auto-accept-edits":
    case "auto":
      return [
        { action: "shell", resource: "*", effect: "ask" },
        { action: "edit", resource: "*", effect: "allow" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "full-access":
      return [];
  }
}

/** The agent's denies, each followed by its own later exceptions. */
function agentRestrictions(
  agentRules: ReadonlyArray<OpenCodeRule>,
  mode: ReadonlyArray<OpenCodeRule>,
): ReadonlyArray<OpenCodeRule> {
  const deniedActions: Array<string> = [];
  const kept: Array<OpenCodeRule> = [];
  for (const rule of agentRules) {
    if (rule.effect === "deny") {
      deniedActions.push(rule.action);
      kept.push(rule);
      continue;
    }
    if (!deniedActions.some((action) => actionsOverlap(action, rule.action))) continue;
    const modeAsks = mode.some(
      (modeRule) => modeRule.effect === "ask" && actionsOverlap(modeRule.action, rule.action),
    );
    kept.push(rule.effect === "allow" && modeAsks ? { ...rule, effect: "ask" } : rule);
  }
  return kept;
}

export function openCodeSessionRules(input: {
  readonly runtimeMode: RuntimeMode;
  /** The session agent's rules, from `/api/agent`. */
  readonly agentRules: ReadonlyArray<OpenCodeRule>;
  readonly toolKey: string;
  /** The browser tools (default true; false when a remote OpenCode server cannot reach loopback). */
  readonly browserTools?: boolean;
  readonly roomTools: boolean;
  /** The page tools: a page shows only in the caller's own thread, so they never ask. */
  readonly agentPages?: boolean;
  /** `ask_user_to_run`: it only shows the user a card, so it never asks. */
  readonly commandRequests?: boolean;
  /** The device tools: the user turned on "Agents can use devices", so they never ask. */
  readonly deviceTools?: boolean;
  /** Computer-use and Chrome tools: ComputerControlService handles per-app/tab approvals itself. */
  readonly computerTools?: boolean;
  /**
   * Git commands that only look around run without a question here (default
   * true), so in the modes that accept edits, an edit to git's own folder asks.
   */
  readonly runsGitUnasked?: boolean;
}): ReadonlyArray<OpenCodeRule> {
  const mode = modeRules(input.runtimeMode);
  const acceptsEdits = input.runtimeMode === "auto-accept-edits" || input.runtimeMode === "auto";
  const servers: ReadonlyArray<{ readonly prefix: string; readonly own: string | false }> = [
    {
      prefix: BROWSER_SERVER_PREFIX,
      own: input.browserTools !== false && openCodeBrowserServerName(input.toolKey),
    },
    { prefix: ROOM_SERVER_PREFIX, own: input.roomTools && openCodeRoomServerName(input.toolKey) },
    {
      prefix: PAGES_SERVER_PREFIX,
      own: input.agentPages === true && openCodePagesServerName(input.toolKey),
    },
    {
      prefix: COMMANDS_SERVER_PREFIX,
      own: input.commandRequests === true && openCodeCommandsServerName(input.toolKey),
    },
    {
      prefix: DEVICE_SERVER_PREFIX,
      own: input.deviceTools === true && openCodeDeviceServerName(input.toolKey),
    },
    {
      prefix: COMPUTER_SERVER_PREFIX,
      own: input.computerTools === true && openCodeComputerServerName(input.toolKey),
    },
  ];
  /**
   * What a rule says of Threadlines' tools, kept to this thread's own. A rule
   * reaches them through a `*` in place of the thread's key: `*`,
   * `threadlines_*` or `threadlines_b_*_browser_click`.
   */
  const ownToolsOnly = (rule: OpenCodeRule): ReadonlyArray<OpenCodeRule> => {
    const star = rule.action.indexOf("*");
    if (star === -1) return [];
    const rest = rule.action.slice(star);
    return servers
      .filter(({ prefix }) => prefix.startsWith(rule.action.slice(0, star)))
      .flatMap(({ prefix, own }): ReadonlyArray<OpenCodeRule> => [
        { action: `${prefix}${rest}`, resource: rule.resource, effect: "deny" },
        ...(own ? [{ ...rule, action: `${own}${rest}` }] : []),
      ]);
  };
  return [
    ...mode,
    ...ownToolsOnly({ action: "*", resource: "*", effect: "allow" }),
    // An exception such as `*` would open the other threads' tools again.
    ...agentRestrictions(input.agentRules, mode).flatMap((rule) =>
      rule.effect === "deny" ? [rule] : [rule, ...ownToolsOnly(rule)],
    ),
    ...(acceptsEdits && input.runsGitUnasked !== false ? gitFolderRules(input.agentRules) : []),
    // Last: neither the user's own config nor a mode may allow these again.
    ...OPENCODE_SESSION_TOOL_DENIES,
  ];
}

/** What the user allowed for a session: the request's own words, and what OpenCode would save. */
export interface OpenCodeGrant {
  readonly action: string;
  readonly save?: ReadonlyArray<string> | undefined;
  readonly resources: ReadonlyArray<string>;
}

/**
 * "Allow for this session" without OpenCode's project-wide save: a session's
 * rules once a request is allowed on it. The last match wins, and what OpenCode
 * would save is wider than what the user saw (`npm *` for `npm test`), so it
 * goes in front of the first deny for that action. An exception behind a deny
 * may still ask: what lies wholly inside it is allowed right after it. Every
 * other rule keeps its place, so this only ever turns an ask into an allow.
 */
export function openCodeRulesWithGrant(
  current: ReadonlyArray<OpenCodeRule>,
  { action, save = [], resources }: OpenCodeGrant,
): ReadonlyArray<OpenCodeRule> {
  const hasWildcard = (text: string) => /[*?]/u.test(text);
  // Only a plugin could name an action so, and the rule would reach other tools.
  if (hasWildcard(action)) return current;
  // A command such as `cat *.env` can't be written as a rule for just itself.
  // OpenCode saves no pattern for what it can't read (it asks for every folder
  // then), so that asks again.
  const exact = resources.filter((resource) => !hasWildcard(resource));
  const allow = (resource: string): OpenCodeRule => ({ action, resource, effect: "allow" });
  const isGranted = (rule: OpenCodeRule) =>
    rule.action === action && rule.effect === "allow" && save.includes(rule.resource);
  const firstDeny = current.findIndex(
    (rule) => rule.effect === "deny" && actionsOverlap(action, rule.action),
  );
  const grantAt = firstDeny === -1 ? current.length : firstDeny;
  const rules = [
    ...current.slice(0, grantAt).filter((rule) => !isGranted(rule)),
    ...save.map(allow),
    ...current.slice(grantAt),
  ];
  for (const resource of [...save, ...exact]) {
    const decidedAt = rules.findLastIndex(
      (rule) => wildcardMatch(action, rule.action) && covers(rule.resource, resource),
    );
    const effect = rules[decidedAt]?.effect ?? "ask";
    if (effect === "ask") rules.splice(decidedAt + 1, 0, allow(resource));
  }
  return rules;
}

export function isOpenCodeRule(value: unknown): value is OpenCodeRule {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.action === "string" &&
    typeof record.resource === "string" &&
    (record.effect === "allow" || record.effect === "deny" || record.effect === "ask")
  );
}

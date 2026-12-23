/**
 * OpenCodeRules — the permission rules Threadlines puts on OpenCode sessions.
 *
 * OpenCode merges an agent's rules with the session's, and the last matching
 * rule wins. So the session ruleset is built in layers:
 *
 *   1. what the runtime mode asks about (Supervised asks for shell and edits);
 *   2. the Threadlines tool servers: every one denied, then this thread's own
 *      allowed. A deny whose resource is `*` also hides the tool, so each
 *      session sees only its own browser and room tools even though OpenCode
 *      registers tool servers per directory, not per session;
 *   3. the agent's restrictions again, last, so neither layer above softens a
 *      deny the user configured (`rm *: deny` stays a deny, and so does a
 *      deny of Threadlines' own tools). A deny's later exceptions come along
 *      (the plan agent denies edits but allows its plan files), never looser
 *      than the mode: an exception the mode would ask about still asks;
 *   4. a deny of OpenCode's tools for changing other sessions, which nothing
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

/** OpenCode's own wildcard: `*` is any run of characters, `?` any one. */
function wildcardMatch(input: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s").test(input);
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
}): ReadonlyArray<OpenCodeRule> {
  const mode = modeRules(input.runtimeMode);
  return [
    ...mode,
    { action: `${BROWSER_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    { action: `${ROOM_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    { action: `${PAGES_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    { action: `${COMMANDS_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    { action: `${DEVICE_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    { action: `${COMPUTER_SERVER_PREFIX}*`, resource: "*", effect: "deny" },
    ...(input.browserTools !== false
      ? [
          {
            action: `${openCodeBrowserServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...(input.roomTools
      ? [
          {
            action: `${openCodeRoomServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...(input.agentPages === true
      ? [
          {
            action: `${openCodePagesServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...(input.commandRequests === true
      ? [
          {
            action: `${openCodeCommandsServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...(input.deviceTools === true
      ? [
          {
            action: `${openCodeDeviceServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...(input.computerTools === true
      ? [
          {
            action: `${openCodeComputerServerName(input.toolKey)}_*`,
            resource: "*",
            effect: "allow",
          } satisfies OpenCodeRule,
        ]
      : []),
    ...agentRestrictions(input.agentRules, mode),
    // Last: neither the user's own config nor a mode may allow these again.
    ...OPENCODE_SESSION_TOOL_DENIES,
  ];
}

/**
 * "Allow for this session" without OpenCode's project-wide save: a session's
 * rules once the request's own `save` patterns are allowed on it. A pattern is
 * wider than what the user saw (`npm *` for `npm test`) and the last match
 * wins, so it goes in front of the first deny for that action. What the user
 * did see may be an exception behind a deny that still asks: it is allowed
 * right after the rule that asks. Every other rule keeps its place.
 */
export function openCodeRulesWithGrant(
  current: ReadonlyArray<OpenCodeRule>,
  request: {
    readonly action: string;
    readonly save?: ReadonlyArray<string> | undefined;
    readonly resources: ReadonlyArray<string>;
  },
): ReadonlyArray<OpenCodeRule> {
  const { action, resources } = request;
  const patterns = request.save && request.save.length > 0 ? request.save : resources;
  const allow = (resource: string): OpenCodeRule => ({ action, resource, effect: "allow" });
  const isGranted = (rule: OpenCodeRule) =>
    rule.action === action && rule.effect === "allow" && patterns.includes(rule.resource);
  const firstDeny = current.findIndex(
    (rule) => rule.effect === "deny" && actionsOverlap(action, rule.action),
  );
  const grantAt = firstDeny === -1 ? current.length : firstDeny;
  const rules = [
    ...current.slice(0, grantAt).filter((rule) => !isGranted(rule)),
    ...patterns.map(allow),
    ...current.slice(grantAt),
  ];
  for (const resource of resources) {
    // As a rule, `cat *.env` would also allow a `cat secret.env` the user
    // denies, and there is no way to write it literally. It asks again.
    if (/[*?]/u.test(resource)) continue;
    const decidedAt = rules.findLastIndex(
      (rule) => wildcardMatch(action, rule.action) && wildcardMatch(resource, rule.resource),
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

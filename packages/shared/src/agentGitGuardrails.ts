import {
  AGENT_GIT_SCOPES,
  type AgentGitScope,
  type ProviderTurnOrigin,
  type ServerSettings,
} from "@threadlines/contracts";

import {
  extractShellCommands,
  type ExtractedShellCommand,
  type ShellDialect,
} from "./shellCommandSafety.ts";
import { stripAiCoAuthorTrailers } from "./sourceControl.ts";

export type AgentGitActionKind =
  | "commits"
  | "push"
  | "pullRequests"
  | "forcePush"
  | "aiTrailers"
  | "stdinCommit";

export interface AgentGitRulesConfig {
  readonly blockCommitsIn: ReadonlyArray<AgentGitScope>;
  readonly blockPushIn: ReadonlyArray<AgentGitScope>;
  readonly blockPullRequestsIn: ReadonlyArray<AgentGitScope>;
  readonly blockForcePushIn: ReadonlyArray<AgentGitScope>;
  readonly blockAiTrailers: boolean;
}

export interface AgentGitTurnPolicy {
  readonly activeScopes: ReadonlyArray<AgentGitScope>;
  readonly rules: AgentGitRulesConfig;
}

export interface AgentGitCommandInspection {
  readonly commits: boolean;
  readonly push: boolean;
  readonly forcePush: boolean;
  readonly pullRequests: boolean;
  readonly aiTrailers: boolean;
}

export type AgentGitGuardVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly rule: AgentGitActionKind;
      readonly matchingScopes: ReadonlyArray<AgentGitScope>;
      readonly reason: string;
    };

export const AGENT_GIT_SCOPE_LABELS: Readonly<Record<AgentGitScope, string>> = {
  chats: "Interactive chats",
  childThreads: "Child threads",
  goals: "/goal runs",
  scheduledTasks: "Scheduled tasks",
};

export const AGENT_GIT_SCOPE_DESCRIPTIONS: Readonly<Record<AgentGitScope, string>> = {
  chats: "Normal chats and project lead chats",
  childThreads: "Threads started by another agent",
  goals: "Autonomous /goal loops",
  scheduledTasks: "Scheduled and event-triggered runs",
};

const AGENT_GIT_SCOPE_SHORT_LABELS: Readonly<Record<AgentGitScope, string>> = {
  chats: "chats",
  childThreads: "child threads",
  goals: "/goal runs",
  scheduledTasks: "scheduled tasks",
};

const SCOPE_RANK = new Map<AgentGitScope, number>(
  AGENT_GIT_SCOPES.map((scope, index) => [scope, index]),
);

/** Deduplicates and sorts blocked scopes into canonical `AGENT_GIT_SCOPES` order. */
export function normalizeAgentGitBlockedScopes(
  scopes: ReadonlyArray<AgentGitScope> | undefined,
): ReadonlyArray<AgentGitScope> {
  if (!scopes || scopes.length === 0) {
    return [];
  }
  const unique = new Set<AgentGitScope>();
  for (const scope of scopes) {
    if (SCOPE_RANK.has(scope)) {
      unique.add(scope);
    }
  }
  return AGENT_GIT_SCOPES.filter((scope) => unique.has(scope));
}

export function areAgentGitBlockedScopesEqual(
  left: ReadonlyArray<AgentGitScope>,
  right: ReadonlyArray<AgentGitScope>,
): boolean {
  const a = normalizeAgentGitBlockedScopes(left);
  const b = normalizeAgentGitBlockedScopes(right);
  if (a.length !== b.length) return false;
  return a.every((scope, index) => scope === b[index]);
}

function joinNaturalList(items: ReadonlyArray<string>): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** Concise label for the settings menu trigger button. */
export function formatAgentGitBlockedScopesTriggerLabel(
  blocked: ReadonlyArray<AgentGitScope>,
): string {
  const normalized = normalizeAgentGitBlockedScopes(blocked);
  if (normalized.length === 0) {
    return "Allowed everywhere";
  }
  if (normalized.length === AGENT_GIT_SCOPES.length) {
    return "Blocked everywhere";
  }
  const allowed = AGENT_GIT_SCOPES.filter((scope) => !normalized.includes(scope));
  if (allowed.length === 1) {
    return `Allowed in ${AGENT_GIT_SCOPE_SHORT_LABELS[allowed[0]!]} only`;
  }
  if (normalized.length === 1) {
    return `Blocked in ${AGENT_GIT_SCOPE_SHORT_LABELS[normalized[0]!]}`;
  }
  return `Blocked in ${normalized.map((scope) => AGENT_GIT_SCOPE_SHORT_LABELS[scope]).join(", ")}`;
}

/** Full plain-English summary used in Settings row status lines and `app_guide`. */
export function formatAgentGitBlockedScopesDescription(
  blocked: ReadonlyArray<AgentGitScope>,
): string {
  const normalized = normalizeAgentGitBlockedScopes(blocked);
  if (normalized.length === 0) {
    return "Allowed everywhere";
  }
  if (normalized.length === AGENT_GIT_SCOPES.length) {
    return "Blocked everywhere";
  }
  return `Blocked in ${joinNaturalList(normalized.map((scope) => AGENT_GIT_SCOPE_SHORT_LABELS[scope]))}`;
}

export interface ResolveActiveAgentGitScopesInput {
  readonly goalActive: boolean;
  readonly isAttachedChild: boolean;
  readonly hasRemoteOrigin: boolean;
  readonly stopsWithParent: boolean;
  readonly hasScheduledRun: boolean;
  readonly turnOrigin?: ProviderTurnOrigin | undefined;
  readonly fromThreadKind?: "request" | "report" | undefined;
  readonly scheduledTaskId?: string | undefined;
  /** True when a person initiated or continued the current turn in a scheduled-run thread. */
  readonly isPersonTurn?: boolean | undefined;
}

/**
 * Resolves the active Agent Git rule scopes for a thread/turn.
 * When multiple automated scopes overlap (for example, a `/goal` run inside an
 * attached child thread), every matching scope is returned and the union of
 * their restrictions applies.
 */
export function resolveActiveAgentGitScopes(
  input: ResolveActiveAgentGitScopesInput,
): ReadonlyArray<AgentGitScope> {
  const active: AgentGitScope[] = [];
  const isChildScope =
    input.isAttachedChild ||
    input.hasRemoteOrigin ||
    input.stopsWithParent ||
    input.fromThreadKind === "request";
  const isScheduledScope =
    input.turnOrigin === "task" ||
    input.scheduledTaskId !== undefined ||
    (input.hasScheduledRun && input.isPersonTurn !== true);

  if (isChildScope) {
    active.push("childThreads");
  }
  if (input.goalActive) {
    active.push("goals");
  }
  if (isScheduledScope) {
    active.push("scheduledTasks");
  }
  if (active.length === 0) {
    return ["chats"];
  }
  return normalizeAgentGitBlockedScopes(active);
}

// ---------------------------------------------------------------------------
// Command inspection
// ---------------------------------------------------------------------------

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
  "--super-prefix",
  "--list-cmds",
]);

const GIT_COMMIT_VALUE_OPTIONS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--fixup",
  "--squash",
  "-t",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "--trailer",
  "-U",
  "--unified",
  "--inter-hunk-context",
  "--pathspec-from-file",
]);

const GIT_COMMIT_MESSAGE_VALUE_OPTIONS = new Set(["-m", "--message", "--trailer"]);

const GIT_PUSH_VALUE_OPTIONS = new Set([
  "--repo",
  "--receive-pack",
  "--exec",
  "-o",
  "--push-option",
  "--recurse-submodules",
]);

const GH_GLOBAL_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

const GH_API_VALUE_OPTIONS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);

const GLAB_GLOBAL_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

const GLAB_API_VALUE_OPTIONS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "--hostname",
]);

const AZ_GLOBAL_VALUE_OPTIONS = new Set([
  "--organization",
  "--org",
  "--project",
  "-p",
  "--subscription",
  "--output",
  "-o",
  "--query",
]);

const TEA_GLOBAL_VALUE_OPTIONS = new Set([
  "-l",
  "--login",
  "-r",
  "--repo",
  "--remote",
  "-o",
  "--output",
]);

const MARKDOWN_FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;

const AI_FOOTER_PATTERN =
  /^\s*(?:🤖\s*)?(?:generated|authored|created)\s+(?:with|by)\s+\[?(?:claude(?:\s+code)?|codex|openai\s+codex|cursor|antigravity|gemini|opencode|github\s+copilot|copilot|aider|windsurf|cline|roo\s+code|devin|threadlines|amp|pi|grok(?:\s+build)?)\b/i;

/**
 * Returns true when `text` contains a recognized AI `Co-Authored-By:` trailer
 * or standalone AI-generated footer outside fenced markdown code blocks.
 * Human co-authors and ordinary prose are left alone.
 */
export function hasAiAttributionTrailer(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }
  if (stripAiCoAuthorTrailers(text).stripped) {
    return true;
  }
  const lines = text.split(/\r?\n/);
  let activeFence: { readonly marker: string; readonly length: number } | null = null;
  for (const line of lines) {
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    if (fenceMatch !== null) {
      const token = fenceMatch[1]!;
      const marker = token[0]!;
      if (activeFence === null) {
        activeFence = { marker, length: token.length };
      } else if (
        activeFence.marker === marker &&
        token.length >= activeFence.length &&
        line.trim().slice(token.length).trim().length === 0
      ) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence === null && AI_FOOTER_PATTERN.test(line)) {
      return true;
    }
  }
  return false;
}

function parseGitSubcommand(
  args: ReadonlyArray<string>,
): { readonly sub: string; readonly rest: ReadonlyArray<string> } | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return { sub: arg.toLowerCase(), rest: args.slice(index + 1) };
  }
  return null;
}

const GIT_COMMIT_SHORT_VALUE_FLAGS = new Set(["m", "F", "C", "c", "t", "U"]);
const STDIN_MESSAGE_FILE_TARGETS = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);

function isStdinMessageFileTarget(value: string | undefined): boolean {
  return value !== undefined && STDIN_MESSAGE_FILE_TARGETS.has(value.trim());
}

function normalizeGitTrailerValue(value: string): string {
  return value.replace(/^(\s*co-authored-by)\s*=/i, "$1: ");
}

function inspectGitCommit(
  rest: ReadonlyArray<string>,
  command: ExtractedShellCommand,
): {
  readonly isCommit: boolean;
  readonly hasAiTrailer: boolean;
  readonly brokenStdinCommit: boolean;
} {
  let dryRun = false;
  let readsMessageFromStdin = false;
  const messagePayloads: string[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      break;
    }
    if (arg === "-h" || arg === "--help") {
      return { isCommit: false, hasAiTrailer: false, brokenStdinCommit: false };
    }
    if (GIT_COMMIT_VALUE_OPTIONS.has(arg)) {
      const value = rest[index + 1];
      if (value !== undefined && GIT_COMMIT_MESSAGE_VALUE_OPTIONS.has(arg)) {
        messagePayloads.push(arg === "--trailer" ? normalizeGitTrailerValue(value) : value);
      }
      if ((arg === "-F" || arg === "--file") && isStdinMessageFileTarget(value)) {
        readsMessageFromStdin = true;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--message=")) {
      messagePayloads.push(arg.slice("--message=".length));
      continue;
    }
    if (arg.startsWith("--file=")) {
      if (isStdinMessageFileTarget(arg.slice("--file=".length))) {
        readsMessageFromStdin = true;
      }
      continue;
    }
    if (arg.startsWith("--trailer=")) {
      messagePayloads.push(normalizeGitTrailerValue(arg.slice("--trailer=".length)));
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      for (let charIndex = 1; charIndex < arg.length; charIndex += 1) {
        const ch = arg[charIndex]!;
        if (ch === "h") {
          return { isCommit: false, hasAiTrailer: false, brokenStdinCommit: false };
        }
        if (!GIT_COMMIT_SHORT_VALUE_FLAGS.has(ch)) {
          continue;
        }
        const attached = arg.slice(charIndex + 1);
        if (attached.length > 0) {
          if (ch === "m") {
            messagePayloads.push(attached);
          } else if (ch === "F" && isStdinMessageFileTarget(attached)) {
            readsMessageFromStdin = true;
          }
        } else {
          const next = rest[index + 1];
          if (next !== undefined && ch === "m") {
            messagePayloads.push(next);
          } else if (ch === "F" && isStdinMessageFileTarget(next)) {
            readsMessageFromStdin = true;
          }
          index += 1;
        }
        break;
      }
      continue;
    }
    if (arg === "--dry-run" || arg === "--short" || arg === "--porcelain" || arg === "--long") {
      dryRun = true;
      continue;
    }
    if (arg === "--no-dry-run") {
      dryRun = false;
      continue;
    }
  }

  const brokenStdinCommit = readsMessageFromStdin && command.stdinSupplied !== true;

  if (dryRun) {
    return { isCommit: false, hasAiTrailer: false, brokenStdinCommit };
  }

  const allPayloads = [
    ...messagePayloads,
    ...command.heredocs.map((entry) => entry.body),
    ...command.hereStrings,
    ...command.pipedInputs,
    ...command.substitutionHeredocs,
  ];
  return {
    isCommit: true,
    hasAiTrailer: allPayloads.some((payload) => hasAiAttributionTrailer(payload)),
    brokenStdinCommit,
  };
}

function inspectGitPush(rest: ReadonlyArray<string>): {
  readonly isPush: boolean;
  readonly isForcePush: boolean;
} {
  let dryRun = false;
  let forcePush = false;
  let afterDoubleDash = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash) {
      if (GIT_PUSH_VALUE_OPTIONS.has(arg)) {
        index += 1;
        continue;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--no-dry-run") {
        dryRun = false;
        continue;
      }
      if (
        arg === "--force" ||
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease=") ||
        arg === "--mirror"
      ) {
        forcePush = true;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
        // Short flag cluster (e.g. `-f`, `-uf`, `-n`, `-nu`, `-uo option`).
        for (let charIndex = 1; charIndex < arg.length; charIndex += 1) {
          const ch = arg[charIndex]!;
          if (ch === "o") {
            if (charIndex === arg.length - 1) {
              index += 1;
            }
            break;
          }
          if (ch === "n") {
            dryRun = true;
          } else if (ch === "f") {
            forcePush = true;
          }
        }
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
    }
    if (arg.startsWith("+")) {
      forcePush = true;
    }
  }

  if (dryRun) {
    return { isPush: false, isForcePush: false };
  }
  return { isPush: true, isForcePush: forcePush };
}

function extractLeadingPositionals(
  args: ReadonlyArray<string>,
  valueOptions: ReadonlySet<string>,
  count: number,
): ReadonlyArray<string> {
  const positionals: string[] = [];
  for (let index = 0; index < args.length && positionals.length < count; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      break;
    }
    if (valueOptions.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positionals.push(arg.toLowerCase());
  }
  return positionals;
}

function collectCommandTextPayloads(command: ExtractedShellCommand): ReadonlyArray<string> {
  const expandedArgs: string[] = [];
  for (const arg of command.args) {
    expandedArgs.push(arg);
    if (arg.startsWith("-")) {
      const eqIndex = arg.indexOf("=");
      if (eqIndex > 0 && eqIndex < arg.length - 1) {
        expandedArgs.push(arg.slice(eqIndex + 1));
      }
    }
  }
  return [
    ...expandedArgs,
    ...command.heredocs.map((entry) => entry.body),
    ...command.hereStrings,
    ...command.pipedInputs,
    ...command.substitutionHeredocs,
  ];
}

function parseApiRequest(
  rest: ReadonlyArray<string>,
  valueOptions: ReadonlySet<string>,
): { readonly isMutating: boolean; readonly endpoint: string | undefined } {
  let method: string | undefined;
  let hasWriteFields = false;
  let endpoint: string | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      endpoint ??= rest[index + 1];
      break;
    }
    if (arg === "-X" || arg === "--method") {
      method = rest[index + 1]?.toUpperCase();
      index += 1;
      continue;
    }
    if (arg.startsWith("--method=")) {
      method = arg.slice("--method=".length).toUpperCase();
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      method = arg.slice(2).toUpperCase();
      continue;
    }
    if (
      arg === "-f" ||
      arg === "-F" ||
      arg === "--field" ||
      arg === "--raw-field" ||
      arg === "--input"
    ) {
      hasWriteFields = true;
      index += 1;
      continue;
    }
    if (
      arg.startsWith("--field=") ||
      arg.startsWith("--raw-field=") ||
      arg.startsWith("--input=") ||
      ((arg.startsWith("-f") || arg.startsWith("-F")) && arg.length > 2)
    ) {
      hasWriteFields = true;
      continue;
    }
    if (valueOptions.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    endpoint ??= arg;
  }

  const isMutating =
    (method !== undefined && method !== "GET" && method !== "HEAD") ||
    (method === undefined && hasWriteFields);
  return { isMutating, endpoint };
}

const GITHUB_GRAPHQL_PR_ACTION_PATTERN =
  /\b(?:createPullRequest|mergePullRequest|enablePullRequestAutoMerge)\b/;
const GITHUB_GRAPHQL_PR_TEXT_PATTERN =
  /\b(?:createPullRequest|mergePullRequest|enablePullRequestAutoMerge|updatePullRequest)\b/;
const GITLAB_GRAPHQL_MR_ACTION_PATTERN = /\b(?:mergeRequestCreate|mergeRequestAccept)\b/;
const GITLAB_GRAPHQL_MR_TEXT_PATTERN =
  /\b(?:mergeRequestCreate|mergeRequestAccept|mergeRequestUpdate)\b/;

function inspectGhCommand(command: ExtractedShellCommand): {
  readonly isPullRequest: boolean;
  readonly hasAiTrailer: boolean;
} {
  const [group, action] = extractLeadingPositionals(command.args, GH_GLOBAL_VALUE_OPTIONS, 2);
  if (group === "pr" && (action === "create" || action === "merge")) {
    return {
      isPullRequest: true,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  if (group === "pr" && action === "edit") {
    return {
      isPullRequest: false,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  if (group === "api") {
    const apiIndex = command.args.findIndex((arg) => arg.toLowerCase() === "api");
    const rest = apiIndex >= 0 ? command.args.slice(apiIndex + 1) : [];
    const { isMutating, endpoint } = parseApiRequest(rest, GH_API_VALUE_OPTIONS);
    if (!isMutating || endpoint === undefined) {
      return { isPullRequest: false, hasAiTrailer: false };
    }
    if (/(?:^|\/)pulls(?:\/\d+\/merge)?(?:\?|$)/i.test(endpoint)) {
      return {
        isPullRequest: true,
        hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
          hasAiAttributionTrailer(text),
        ),
      };
    }
    if (/(?:^|\/)graphql(?:\?|$)/i.test(endpoint)) {
      const payloads = collectCommandTextPayloads(command);
      const isPrMutation = payloads.some((text) => GITHUB_GRAPHQL_PR_ACTION_PATTERN.test(text));
      const touchesPrText =
        isPrMutation || payloads.some((text) => GITHUB_GRAPHQL_PR_TEXT_PATTERN.test(text));
      return {
        isPullRequest: isPrMutation,
        hasAiTrailer: touchesPrText && payloads.some((text) => hasAiAttributionTrailer(text)),
      };
    }
  }
  return { isPullRequest: false, hasAiTrailer: false };
}

function inspectGlabCommand(command: ExtractedShellCommand): {
  readonly isPullRequest: boolean;
  readonly hasAiTrailer: boolean;
} {
  const [group, action] = extractLeadingPositionals(command.args, GLAB_GLOBAL_VALUE_OPTIONS, 2);
  if (group === "mr" && (action === "create" || action === "merge")) {
    return {
      isPullRequest: true,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  if (group === "mr" && action === "update") {
    return {
      isPullRequest: false,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  if (group === "api") {
    const apiIndex = command.args.findIndex((arg) => arg.toLowerCase() === "api");
    const rest = apiIndex >= 0 ? command.args.slice(apiIndex + 1) : [];
    const { isMutating, endpoint } = parseApiRequest(rest, GLAB_API_VALUE_OPTIONS);
    if (!isMutating || endpoint === undefined) {
      return { isPullRequest: false, hasAiTrailer: false };
    }
    if (/(?:^|\/)merge_requests(?:\/\d+\/merge)?(?:\?|$)/i.test(endpoint)) {
      return {
        isPullRequest: true,
        hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
          hasAiAttributionTrailer(text),
        ),
      };
    }
    if (/(?:^|\/)graphql(?:\?|$)/i.test(endpoint)) {
      const payloads = collectCommandTextPayloads(command);
      const isMrMutation = payloads.some((text) => GITLAB_GRAPHQL_MR_ACTION_PATTERN.test(text));
      const touchesMrText =
        isMrMutation || payloads.some((text) => GITLAB_GRAPHQL_MR_TEXT_PATTERN.test(text));
      return {
        isPullRequest: isMrMutation,
        hasAiTrailer: touchesMrText && payloads.some((text) => hasAiAttributionTrailer(text)),
      };
    }
  }
  return { isPullRequest: false, hasAiTrailer: false };
}

function inspectAzCommand(command: ExtractedShellCommand): {
  readonly isPullRequest: boolean;
  readonly hasAiTrailer: boolean;
} {
  const [group, resource, action] = extractLeadingPositionals(
    command.args,
    AZ_GLOBAL_VALUE_OPTIONS,
    3,
  );
  if (group !== "repos" || resource !== "pr") {
    return { isPullRequest: false, hasAiTrailer: false };
  }
  if (action === "create") {
    return {
      isPullRequest: true,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  if (action === "update") {
    let completesPr = false;
    for (let index = 0; index < command.args.length; index += 1) {
      const arg = command.args[index]!.toLowerCase();
      if (arg === "--status") {
        if (command.args[index + 1]?.toLowerCase() === "completed") {
          completesPr = true;
        }
        index += 1;
        continue;
      }
      if (arg === "--status=completed") {
        completesPr = true;
        continue;
      }
      if (arg === "--auto-complete") {
        const next = command.args[index + 1]?.toLowerCase();
        if (next === "true" || next === "1" || next === "yes") {
          completesPr = true;
        }
        index += 1;
        continue;
      }
      if (
        arg === "--auto-complete=true" ||
        arg === "--auto-complete=1" ||
        arg === "--auto-complete=yes"
      ) {
        completesPr = true;
      }
    }
    return {
      isPullRequest: completesPr,
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  return { isPullRequest: false, hasAiTrailer: false };
}

function inspectTeaCommand(command: ExtractedShellCommand): {
  readonly isPullRequest: boolean;
  readonly hasAiTrailer: boolean;
} {
  const [first, second] = extractLeadingPositionals(command.args, TEA_GLOBAL_VALUE_OPTIONS, 2);
  if (
    (first === "pr" || first === "pulls" || first === "pull") &&
    (second === "create" || second === "merge" || second === "edit")
  ) {
    return {
      isPullRequest: second === "create" || second === "merge",
      hasAiTrailer: collectCommandTextPayloads(command).some((text) =>
        hasAiAttributionTrailer(text),
      ),
    };
  }
  return { isPullRequest: false, hasAiTrailer: false };
}

const JJ_GLOBAL_VALUE_OPTIONS = new Set([
  "-R",
  "--repository",
  "--at-operation",
  "--at-op",
  "--config",
  "--config-file",
  "--config-toml",
  "--color",
  "--when",
]);

const JJ_COMMIT_SUBCOMMANDS = new Set([
  "commit",
  "ci",
  "describe",
  "desc",
  "new",
  "squash",
  "split",
]);

const JJ_MESSAGE_SUBCOMMANDS = new Set([
  "commit",
  "ci",
  "describe",
  "desc",
  "new",
  "squash",
  "split",
  "metaedit",
]);

const JJ_MESSAGE_SKIP_VALUE_OPTIONS = new Set([
  ...JJ_GLOBAL_VALUE_OPTIONS,
  "-r",
  "--revision",
  "--revisions",
  "-f",
  "--from",
  "-t",
  "--into",
  "--to",
  "-d",
  "--destination",
  "-A",
  "--insert-after",
  "-B",
  "--insert-before",
  "-o",
  "--onto",
  "--author",
  "--author-timestamp",
  "--tool",
]);

const JJ_PUSH_SKIP_VALUE_OPTIONS = new Set([
  ...JJ_GLOBAL_VALUE_OPTIONS,
  "-b",
  "--bookmark",
  "-c",
  "--change",
  "-r",
  "--revisions",
  "--remote",
]);

function parseJjSubcommand(
  args: ReadonlyArray<string>,
): { readonly sub: string; readonly rest: ReadonlyArray<string> } | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      return null;
    }
    if (arg === "-h" || arg === "--help") {
      return null;
    }
    if (JJ_GLOBAL_VALUE_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return { sub: arg.toLowerCase(), rest: args.slice(index + 1) };
  }
  return null;
}

function hasJjHelpFlag(args: ReadonlyArray<string>, valueOptions: ReadonlySet<string>): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      return false;
    }
    if (arg === "-h" || arg === "--help") {
      return true;
    }
    if (valueOptions.has(arg)) {
      index += 1;
      continue;
    }
  }
  return false;
}

function inspectJjMessagePayloads(
  rest: ReadonlyArray<string>,
  command: ExtractedShellCommand,
): boolean {
  const messagePayloads: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      break;
    }
    if (arg === "-m" || arg === "--message") {
      const value = rest[index + 1];
      if (value !== undefined) {
        messagePayloads.push(value);
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--message=")) {
      messagePayloads.push(arg.slice("--message=".length));
      continue;
    }
    if (arg.startsWith("-m") && arg.length > 2) {
      messagePayloads.push(arg.slice(2));
      continue;
    }
    if (JJ_MESSAGE_SKIP_VALUE_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      const mIndex = arg.indexOf("m", 1);
      if (mIndex !== -1) {
        const attached = arg.slice(mIndex + 1);
        if (attached.length > 0) {
          messagePayloads.push(attached);
        } else {
          const next = rest[index + 1];
          if (next !== undefined) {
            messagePayloads.push(next);
          }
          index += 1;
        }
      }
    }
  }

  const allPayloads = [
    ...messagePayloads,
    ...command.heredocs.map((entry) => entry.body),
    ...command.hereStrings,
    ...command.pipedInputs,
    ...command.substitutionHeredocs,
  ];
  return allPayloads.some((payload) => hasAiAttributionTrailer(payload));
}

function hasJjDryRunFlag(rest: ReadonlyArray<string>, valueOptions: ReadonlySet<string>): boolean {
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      return false;
    }
    if (arg === "--dry-run") {
      return true;
    }
    if (valueOptions.has(arg)) {
      index += 1;
      continue;
    }
  }
  return false;
}

function inspectJjCommand(command: ExtractedShellCommand): {
  readonly isCommit: boolean;
  readonly isPush: boolean;
  readonly isForcePush: boolean;
  readonly hasAiTrailer: boolean;
} {
  const parsed = parseJjSubcommand(command.args);
  if (parsed === null) {
    return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
  }

  if (parsed.sub === "git") {
    const nested = parseJjSubcommand(parsed.rest);
    if (nested?.sub !== "push") {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    if (hasJjHelpFlag(nested.rest, JJ_PUSH_SKIP_VALUE_OPTIONS)) {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    if (hasJjDryRunFlag(nested.rest, JJ_PUSH_SKIP_VALUE_OPTIONS)) {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    // Every non-dry-run `jj git push` can overwrite a rewritten remote bookmark
    // when the remote still matches the last fetch, so enforce both push and
    // force-push policies on it.
    return { isCommit: false, isPush: true, isForcePush: true, hasAiTrailer: false };
  }

  if (parsed.sub === "gerrit") {
    const nested = parseJjSubcommand(parsed.rest);
    if (nested?.sub !== "upload") {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    if (hasJjHelpFlag(nested.rest, JJ_PUSH_SKIP_VALUE_OPTIONS)) {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    if (hasJjDryRunFlag(nested.rest, JJ_PUSH_SKIP_VALUE_OPTIONS)) {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    return { isCommit: false, isPush: true, isForcePush: false, hasAiTrailer: false };
  }

  if (JJ_MESSAGE_SUBCOMMANDS.has(parsed.sub)) {
    const valueOpts = new Set([...JJ_MESSAGE_SKIP_VALUE_OPTIONS, "-m", "--message"]);
    if (hasJjHelpFlag(parsed.rest, valueOpts)) {
      return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
    }
    return {
      isCommit: JJ_COMMIT_SUBCOMMANDS.has(parsed.sub),
      isPush: false,
      isForcePush: false,
      hasAiTrailer: inspectJjMessagePayloads(parsed.rest, command),
    };
  }

  return { isCommit: false, isPush: false, isForcePush: false, hasAiTrailer: false };
}

/** Inspects a shell command string for guarded Git and pull/merge request actions. */
export function inspectAgentGitCommand(
  commandText: string,
  dialect: ShellDialect,
): AgentGitCommandInspection {
  let commits = false;
  let push = false;
  let forcePush = false;
  let pullRequests = false;
  let aiTrailers = false;

  const commands = extractShellCommands(commandText, dialect);
  for (const command of commands) {
    if (command.name === "git") {
      const parsed = parseGitSubcommand(command.args);
      if (parsed === null) continue;
      if (parsed.sub === "commit") {
        const result = inspectGitCommit(parsed.rest, command);
        if (result.isCommit) commits = true;
        if (result.hasAiTrailer) aiTrailers = true;
      } else if (parsed.sub === "push") {
        const result = inspectGitPush(parsed.rest);
        if (result.isPush) push = true;
        if (result.isForcePush) forcePush = true;
      }
      continue;
    }
    if (command.name === "jj") {
      const result = inspectJjCommand(command);
      if (result.isCommit) commits = true;
      if (result.isPush) push = true;
      if (result.isForcePush) forcePush = true;
      if (result.hasAiTrailer) aiTrailers = true;
      continue;
    }
    if (command.name === "gh") {
      const result = inspectGhCommand(command);
      if (result.isPullRequest) pullRequests = true;
      if (result.hasAiTrailer) aiTrailers = true;
      continue;
    }
    if (command.name === "glab") {
      const result = inspectGlabCommand(command);
      if (result.isPullRequest) pullRequests = true;
      if (result.hasAiTrailer) aiTrailers = true;
      continue;
    }
    if (command.name === "az") {
      const result = inspectAzCommand(command);
      if (result.isPullRequest) pullRequests = true;
      if (result.hasAiTrailer) aiTrailers = true;
      continue;
    }
    if (command.name === "tea") {
      const result = inspectTeaCommand(command);
      if (result.isPullRequest) pullRequests = true;
      if (result.hasAiTrailer) aiTrailers = true;
    }
  }

  return { commits, push, forcePush, pullRequests, aiTrailers };
}

export function hasAnyDetectedAgentGitAction(inspection: AgentGitCommandInspection): boolean {
  return (
    inspection.commits ||
    inspection.push ||
    inspection.forcePush ||
    inspection.pullRequests ||
    inspection.aiTrailers
  );
}

/**
 * Returns true if the computer defaults OR any project override on this server
 * restricts at least one action present in `inspection`.
 */
export function hasConfiguredRuleForInspection(
  settings: Pick<
    ServerSettings,
    | "agentGitBlockCommitsIn"
    | "agentGitBlockPushIn"
    | "agentGitBlockPullRequestsIn"
    | "agentGitBlockForcePushIn"
    | "agentGitBlockAiTrailers"
    | "sourceControlProjectOverrides"
  >,
  inspection: AgentGitCommandInspection,
): boolean {
  if (inspection.forcePush && settings.agentGitBlockForcePushIn.length > 0) return true;
  if (inspection.push && settings.agentGitBlockPushIn.length > 0) return true;
  if (inspection.commits && settings.agentGitBlockCommitsIn.length > 0) return true;
  if (inspection.pullRequests && settings.agentGitBlockPullRequestsIn.length > 0) return true;
  if (inspection.aiTrailers && settings.agentGitBlockAiTrailers) return true;

  for (const override of Object.values(settings.sourceControlProjectOverrides ?? {})) {
    if (inspection.forcePush && (override.agentGitBlockForcePushIn?.length ?? 0) > 0) {
      return true;
    }
    if (inspection.push && (override.agentGitBlockPushIn?.length ?? 0) > 0) {
      return true;
    }
    if (inspection.commits && (override.agentGitBlockCommitsIn?.length ?? 0) > 0) {
      return true;
    }
    if (inspection.pullRequests && (override.agentGitBlockPullRequestsIn?.length ?? 0) > 0) {
      return true;
    }
    if (inspection.aiTrailers && override.agentGitBlockAiTrailers === true) {
      return true;
    }
  }
  return false;
}

export function hasAnyRestrictionForPolicy(policy: AgentGitTurnPolicy): boolean {
  if (policy.rules.blockAiTrailers) return true;
  const active = new Set(policy.activeScopes);
  return (
    policy.rules.blockCommitsIn.some((scope) => active.has(scope)) ||
    policy.rules.blockPushIn.some((scope) => active.has(scope)) ||
    policy.rules.blockPullRequestsIn.some((scope) => active.has(scope)) ||
    policy.rules.blockForcePushIn.some((scope) => active.has(scope))
  );
}

function matchingBlockedScopes(
  activeScopes: ReadonlyArray<AgentGitScope>,
  blockedScopes: ReadonlyArray<AgentGitScope>,
): ReadonlyArray<AgentGitScope> {
  if (blockedScopes.length === 0) return [];
  const blocked = new Set(blockedScopes);
  return activeScopes.filter((scope) => blocked.has(scope));
}

function formatScopeClause(scopes: ReadonlyArray<AgentGitScope>): string {
  return joinNaturalList(scopes.map((scope) => AGENT_GIT_SCOPE_SHORT_LABELS[scope]));
}

export const BROKEN_GIT_COMMIT_STDIN_REASON =
  "Blocked: git commit is configured to read the commit message from stdin (-F - / --file=- / /dev/stdin), but nothing feeds stdin, so it would hang waiting for input. Pass -m \"...\", a message file path with -F <path>, or feed stdin with a pipe or heredoc (for example git commit -F - <<'EOF').";

/**
 * Unconditional shell-hang guard that rejects `git commit` invocations reading
 * from stdin (`-F -`, `--file=-`, `/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`)
 * when no pipe, heredoc, here-string, or real file/fd redirect supplies stdin.
 */
export function evaluateUnconditionalAgentGitCommand(
  commandText: string,
  dialect: ShellDialect,
): AgentGitGuardVerdict {
  const commands = extractShellCommands(commandText, dialect);
  for (const command of commands) {
    if (command.name !== "git") continue;
    const parsed = parseGitSubcommand(command.args);
    if (parsed?.sub !== "commit") continue;
    const result = inspectGitCommit(parsed.rest, command);
    if (result.brokenStdinCommit) {
      return {
        allowed: false,
        rule: "stdinCommit",
        matchingScopes: [],
        reason: BROKEN_GIT_COMMIT_STDIN_REASON,
      };
    }
  }
  return { allowed: true };
}

/**
 * Evaluates a shell command against the resolved Agent Git rules policy for
 * the current turn. Checks the most specific / destructive rule first.
 */
export function evaluateAgentGitCommand(
  commandText: string,
  policy: AgentGitTurnPolicy,
  dialect: ShellDialect,
): AgentGitGuardVerdict {
  const inspection = inspectAgentGitCommand(commandText, dialect);
  const policyVerdict = evaluateAgentGitInspection(inspection, policy);
  if (!policyVerdict.allowed) {
    return policyVerdict;
  }
  return evaluateUnconditionalAgentGitCommand(commandText, dialect);
}

export function evaluateAgentGitInspection(
  inspection: AgentGitCommandInspection,
  policy: AgentGitTurnPolicy,
): AgentGitGuardVerdict {
  if (inspection.forcePush) {
    const matched = matchingBlockedScopes(policy.activeScopes, policy.rules.blockForcePushIn);
    if (matched.length > 0) {
      return {
        allowed: false,
        rule: "forcePush",
        matchingScopes: matched,
        reason: `Blocked by Agent Git rules: force-pushing or rewriting remote refs (including jj git push) is disabled for ${formatScopeClause(matched)}. Leave the remote branch or bookmark as is and report what is ready.`,
      };
    }
  }
  if (inspection.push) {
    const matched = matchingBlockedScopes(policy.activeScopes, policy.rules.blockPushIn);
    if (matched.length > 0) {
      return {
        allowed: false,
        rule: "push",
        matchingScopes: matched,
        reason: `Blocked by Agent Git rules: pushing (git push, jj git push, jj gerrit upload) is disabled for ${formatScopeClause(matched)}. Leave commits local and let the user push.`,
      };
    }
  }
  if (inspection.commits) {
    const matched = matchingBlockedScopes(policy.activeScopes, policy.rules.blockCommitsIn);
    if (matched.length > 0) {
      return {
        allowed: false,
        rule: "commits",
        matchingScopes: matched,
        reason: `Blocked by Agent Git rules: creating or reshaping commits (git commit, jj commit, jj describe, jj new, jj squash, jj split) is disabled for ${formatScopeClause(matched)}. Leave changes uncommitted in the working tree for the user.`,
      };
    }
  }
  if (inspection.pullRequests) {
    const matched = matchingBlockedScopes(policy.activeScopes, policy.rules.blockPullRequestsIn);
    if (matched.length > 0) {
      return {
        allowed: false,
        rule: "pullRequests",
        matchingScopes: matched,
        reason: `Blocked by Agent Git rules: creating or merging pull/merge requests is disabled for ${formatScopeClause(matched)}. Let the user open or merge the pull request.`,
      };
    }
  }
  if (inspection.aiTrailers && policy.rules.blockAiTrailers) {
    return {
      allowed: false,
      rule: "aiTrailers",
      matchingScopes: policy.activeScopes,
      reason:
        "Blocked by Agent Git rules: AI Co-Authored-By and Generated-with trailers are disabled for commits and pull requests. Retry without AI attribution trailers.",
    };
  }
  return { allowed: true };
}

/**
 * Formats concise per-turn instructions describing active Agent Git rules.
 * Returns `undefined` when nothing restricts the current turn so default chats
 * pay zero extra tokens.
 */
export function formatAgentGitRulesInstruction(policy: AgentGitTurnPolicy): string | undefined {
  const lines: string[] = [];
  const blockCommits =
    matchingBlockedScopes(policy.activeScopes, policy.rules.blockCommitsIn).length > 0;
  const blockPush = matchingBlockedScopes(policy.activeScopes, policy.rules.blockPushIn).length > 0;
  const blockForcePush =
    matchingBlockedScopes(policy.activeScopes, policy.rules.blockForcePushIn).length > 0;
  const blockPullRequests =
    matchingBlockedScopes(policy.activeScopes, policy.rules.blockPullRequestsIn).length > 0;

  if (blockCommits) {
    lines.push(
      "- Do not run `git commit` or Jujutsu commit commands (`jj commit`, `jj describe`, `jj new`, `jj squash`, `jj split`); leave your edits uncommitted for the user.",
    );
  }
  if (blockPush) {
    lines.push(
      "- Do not run `git push`, `jj git push`, or `jj gerrit upload`; leave commits local for the user to push.",
    );
  } else if (blockForcePush) {
    lines.push(
      "- Do not force-push or rewrite remote refs (`git push --force`, `--force-with-lease`, `--mirror`, `+ref`, or `jj git push`).",
    );
  }
  if (blockPullRequests) {
    lines.push(
      "- Do not create or merge pull requests or merge requests (`gh pr create/merge`, `glab mr create/merge`, `az repos pr create`, `tea pr create/merge`, or API equivalents).",
    );
  }
  if (policy.rules.blockAiTrailers) {
    lines.push(
      "- Never add AI `Co-Authored-By:` or `Generated with` attribution trailers to commit messages or pull/merge request descriptions.",
    );
  }

  if (lines.length === 0) {
    return undefined;
  }

  return [
    "<agent_git_rules>",
    `Active Source Control rules for this turn (${formatScopeClause(policy.activeScopes)}):`,
    ...lines,
    "</agent_git_rules>",
  ].join("\n");
}

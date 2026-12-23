import type * as EffectAcpSchema from "effect-acp/schema";
import { cleanSlashCommands } from "@threadlines/shared/slashCommands";
import { deriveToolActivityPresentation } from "@threadlines/shared/toolActivity";
import type {
  ServerProviderSlashCommand,
  ToolLifecycleItemType,
  UsageTokenTotals,
} from "@threadlines/contracts";

import {
  inspectPromptSuggestion,
  type PromptSuggestionFilterReason,
} from "../promptSuggestions.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AcpSessionMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSessionModeState {
  readonly currentModeId: string;
  readonly availableModes: ReadonlyArray<AcpSessionMode>;
}

export interface AcpToolCallState {
  readonly toolCallId: string;
  readonly kind?: string;
  readonly title?: string;
  /**
   * The agent named the call itself (not a generic "Terminal"): an update
   * that names nothing (ACP sends unchanged fields at will) keeps the name.
   */
  readonly named?: true;
  readonly status?: "pending" | "inProgress" | "completed" | "failed";
  readonly command?: string;
  readonly detail?: string;
  /**
   * The timeline row type, when the agent's `kind` doesn't say it (an MCP
   * call an agent runs as a command). Set by a descriptor's
   * `normalizeToolCall`; absent, the row type follows `kind`.
   */
  readonly itemType?: ToolLifecycleItemType;
  /**
   * In-memory tag of which MCP wire shape `normalizeToolCall` established
   * (`wrapper` vs `direct`), preserved across merges so later updates are only
   * validated against that same form. Not written to `data`.
   */
  readonly mcpCallMode?: "wrapper" | "direct";
  readonly data: Record<string, unknown>;
}

/**
 * One report of a tool call as the agent sent it: a `tool_call` or
 * `tool_call_update`, or a permission request's call. Read by a descriptor's
 * `normalizeToolCall`, which needs what this report says, not only the
 * merged state.
 */
export interface AcpToolCallReport {
  readonly title?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly rawInput?: unknown;
  readonly content?: ReadonlyArray<{ readonly type: string }> | null | undefined;
  readonly locations?: ReadonlyArray<unknown> | null | undefined;
  readonly _meta?: unknown;
}

export interface AcpPlanUpdate {
  readonly explanation?: string | null;
  readonly plan: ReadonlyArray<{
    readonly step: string;
    readonly status: "pending" | "inProgress" | "completed";
  }>;
}

export interface AcpPermissionRequest {
  readonly kind: string | "unknown";
  readonly detail?: string;
  readonly toolCall?: AcpToolCallState;
}

export interface AcpCompactionState {
  readonly compactionId: string;
  readonly status: "inProgress" | "completed" | "failed" | "cancelled";
  readonly summary?: string;
  readonly error?: string;
}

export interface AcpCompactionPatch {
  readonly isSummaryChunk?: true;
  readonly clearSummary?: true;
  readonly replaceSummary?: string;
  readonly appendSummary?: string;
  readonly clearError?: true;
  readonly error?: string;
}

const ACP_COMPACTION_SUMMARY_MAX_CHARS = 4_000;
const ACP_COMPACTION_ERROR_MAX_CHARS = 500;

function extractAcpContentBlockText(block: EffectAcpSchema.ContentBlock): string {
  return block.type === "text" ? block.text : "";
}

function extractAcpContentBlocksText(blocks: ReadonlyArray<EffectAcpSchema.ContentBlock>): string {
  return blocks
    .map(extractAcpContentBlockText)
    .filter((chunk) => chunk.length > 0)
    .join("");
}

function boundCompactionSummary(
  value: string,
  options?: { readonly trim?: boolean },
): string | undefined {
  const normalized = options?.trim === false ? value : value.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.length <= ACP_COMPACTION_SUMMARY_MAX_CHARS
    ? normalized
    : `${normalized.slice(0, ACP_COMPACTION_SUMMARY_MAX_CHARS - 1)}…`;
}

function normalizeAcpCompactionStatus(
  status: EffectAcpSchema.CompactionStatus,
): AcpCompactionState["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "inProgress";
  }
}

export function mergeCompactionState(
  previous: AcpCompactionState | undefined,
  next: AcpCompactionState,
  patch?: AcpCompactionPatch,
): AcpCompactionState {
  if (patch?.isSummaryChunk === true) {
    const combinedRaw = `${previous?.summary ?? ""}${patch.appendSummary ?? ""}`;
    const summary = boundCompactionSummary(combinedRaw, { trim: false });
    return {
      compactionId: next.compactionId,
      status: previous?.status ?? "inProgress",
      ...(summary !== undefined ? { summary } : {}),
      ...(previous?.error !== undefined ? { error: previous.error } : {}),
    };
  }

  const summary =
    patch?.clearSummary === true
      ? undefined
      : patch?.replaceSummary !== undefined
        ? boundCompactionSummary(patch.replaceSummary, {
            trim: next.status !== "inProgress",
          })
        : previous?.summary !== undefined
          ? next.status === "inProgress"
            ? previous.summary
            : boundCompactionSummary(previous.summary)
          : undefined;
  const error =
    patch?.clearError === true
      ? undefined
      : patch?.error !== undefined
        ? patch.error
        : previous?.error;

  return {
    compactionId: next.compactionId,
    status: next.status,
    ...(summary !== undefined ? { summary } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export type AcpParsedSessionEvent =
  | { readonly _tag: "SessionTitle"; readonly title: string | null }
  | {
      readonly _tag: "ModeChanged";
      readonly modeId: string;
    }
  | {
      readonly _tag: "AssistantItemStarted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "AssistantItemCompleted";
      readonly itemId: string;
    }
  | {
      readonly _tag: "PlanUpdated";
      readonly payload: AcpPlanUpdate;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ToolCallUpdated";
      readonly toolCall: AcpToolCallState;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "CompactionUpdated";
      readonly compaction: AcpCompactionState;
      readonly patch?: AcpCompactionPatch;
      readonly rawPayload: unknown;
    }
  | {
      readonly _tag: "ContentDelta";
      readonly itemId?: string;
      readonly text: string;
      readonly rawPayload: unknown;
    }
  | {
      /** Provider-side turn status, e.g. fx's "Rate limited · retrying" recovery. */
      readonly _tag: "SessionStatus";
      readonly message: string;
    }
  | {
      /** The agent's reasoning text, from ACP `agent_thought_chunk`. */
      readonly _tag: "ReasoningDelta";
      readonly text: string;
      readonly rawPayload: unknown;
    }
  | {
      /** How full the context window is, from ACP `usage_update`. */
      readonly _tag: "ContextUsage";
      readonly usedTokens: number;
      readonly maxTokens?: number;
    }
  | {
      /** The session's running cost in USD so far, from ACP `usage_update`. */
      readonly _tag: "SessionCost";
      readonly totalUsd: number;
    }
  | {
      /** The commands the agent runs on `/<name>`, from ACP `available_commands_update`. */
      readonly _tag: "AvailableCommandsUpdated";
      readonly commands: ReadonlyArray<ServerProviderSlashCommand>;
    }
  | {
      /**
       * Predicted next user prompts from ACP `prompt_suggestions_update`.
       * `explicitWithdrawal` is true only when the agent sent an empty list
       * (`[]`) to withdraw suggestions; a non-empty list whose candidates were
       * all locally unsupported or rejected leaves `suggestion: null` with
       * `explicitWithdrawal: false` so fallback sampling can still run.
       */
      readonly _tag: "PromptSuggestionsUpdated";
      readonly suggestion: string | null;
      readonly explicitWithdrawal: boolean;
      readonly filterReason?: PromptSuggestionFilterReason | "unsupported-block" | "empty-prompt";
      readonly rawPayload: unknown;
    };

type AcpSessionSetupResponse =
  | EffectAcpSchema.LoadSessionResponse
  | EffectAcpSchema.NewSessionResponse
  | EffectAcpSchema.ResumeSessionResponse;

type AcpToolCallUpdate = Extract<
  EffectAcpSchema.SessionNotification["update"],
  { readonly sessionUpdate: "tool_call" | "tool_call_update" }
>;

/**
 * The config option that selects the model. Prefers the conventional `model`
 * id, then falls back to the first `model`-category select — some agents
 * (fx) file a `provider` picker under the same category ahead of the model.
 */
export function findModelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): EffectAcpSchema.SessionConfigOption | undefined {
  if (!configOptions) return undefined;
  const byId = configOptions.find(
    (option) => option.id.trim().toLowerCase() === "model" && option.type === "select",
  );
  if (byId) return byId;
  return configOptions.find(
    (option) =>
      option.category === "model" &&
      option.type === "select" &&
      option.id.trim().length > 0 &&
      option.id.trim().toLowerCase() !== "provider",
  );
}

export function extractModelConfigId(sessionResponse: AcpSessionSetupResponse): string | undefined {
  return findModelConfigOption(sessionResponse.configOptions)?.id.trim();
}

/** Ids of the config options that stand in for the older `modes` / `models` fields. */
export const LEGACY_MODE_OPTION_ID = "mode";
export const LEGACY_MODEL_OPTION_ID = "model";

/** An option that lets the user choose the agent's mode (its id or category says so). */
export function isModeConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  return option.category === "mode" || option.id.trim().toLowerCase() === LEGACY_MODE_OPTION_ID;
}

/**
 * The config option that selects the agent's reasoning / thinking level, by
 * ACP's standard `thought_level` category. Only select options qualify.
 */
export function findThoughtLevelConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): EffectAcpSchema.SessionConfigOption | undefined {
  if (!configOptions) return undefined;
  return configOptions.find(
    (option) =>
      option.category === "thought_level" &&
      option.type === "select" &&
      option.id.trim().length > 0,
  );
}

/**
 * The older `modes` and `models` session fields as config options, each only
 * where the agent lists no option of its own for it. Agents driven through
 * their own controls (`sessionControls: "native"`) then need one code path:
 * options. The runtime routes a change of these two to `session/set_mode` /
 * `session/set_model`. A stand-in never shares an id with an option the
 * agent lists.
 */
export function legacyControlConfigOptions(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly modeState: AcpSessionModeState | undefined;
  readonly modelState: EffectAcpSchema.SessionModelState | null | undefined;
}): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  const legacy: Array<EffectAcpSchema.SessionConfigOption> = [];
  if (input.modeState && !input.configOptions.some(isModeConfigOption)) {
    legacy.push({
      type: "select",
      id: LEGACY_MODE_OPTION_ID,
      name: "Mode",
      category: "mode",
      currentValue: input.modeState.currentModeId,
      options: input.modeState.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    });
  }
  const models = (input.modelState?.availableModels ?? []).flatMap((model) => {
    const value = model.modelId.trim();
    return value ? [{ value, name: model.name.trim() || value }] : [];
  });
  const currentModel = input.modelState?.currentModelId.trim();
  const modelIdTaken = input.configOptions.some(
    (option) => option.id.trim().toLowerCase() === LEGACY_MODEL_OPTION_ID,
  );
  if (
    currentModel &&
    models.length > 0 &&
    !modelIdTaken &&
    !findModelConfigOption(input.configOptions)
  ) {
    legacy.push({
      type: "select",
      id: LEGACY_MODEL_OPTION_ID,
      name: "Model",
      category: "model",
      currentValue: currentModel,
      options: models,
    });
  }
  return legacy;
}

export function findSessionConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  configId: string,
): EffectAcpSchema.SessionConfigOption | undefined {
  if (!configOptions) {
    return undefined;
  }
  const normalizedConfigId = configId.trim();
  if (!normalizedConfigId) {
    return undefined;
  }
  return configOptions.find((option) => option.id.trim() === normalizedConfigId);
}

export function collectSessionConfigOptionValues(
  configOption: EffectAcpSchema.SessionConfigOption,
): ReadonlyArray<string> {
  if (configOption.type !== "select") {
    return [];
  }
  return configOption.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

export function parseSessionModeState(
  sessionResponse: AcpSessionSetupResponse,
): AcpSessionModeState | undefined {
  const modes = sessionResponse.modes;
  if (!modes) return undefined;
  const currentModeId = modes.currentModeId.trim();
  if (!currentModeId) {
    return undefined;
  }
  const availableModes = modes.availableModes
    .map((mode) => {
      const id = mode.id.trim();
      const name = mode.name.trim();
      if (!id || !name) {
        return undefined;
      }
      const description = mode.description?.trim() || undefined;
      return description !== undefined
        ? ({ id, name, description } satisfies AcpSessionMode)
        : ({ id, name } satisfies AcpSessionMode);
    })
    .filter((mode): mode is AcpSessionMode => mode !== undefined);
  if (availableModes.length === 0) {
    return undefined;
  }
  return {
    currentModeId,
    availableModes,
  };
}

function normalizePlanStepStatus(raw: unknown): "pending" | "inProgress" | "completed" {
  switch (raw) {
    case "completed":
      return "completed";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    default:
      return "pending";
  }
}

function normalizeToolCallStatus(
  raw: unknown,
  fallback?: "pending" | "inProgress" | "completed" | "failed",
): "pending" | "inProgress" | "completed" | "failed" | undefined {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return fallback;
  }
}

function normalizeCommandValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts = value
    .map((entry) => (typeof entry === "string" && entry.trim().length > 0 ? entry.trim() : null))
    .filter((entry): entry is string => entry !== null);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractCommandFromTitle(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const match = /`([^`]+)`/.exec(title);
  return match?.[1]?.trim() || undefined;
}

/** The first present field among the spellings agents use for it. */
function firstField(record: Record<string, unknown>, keys: ReadonlyArray<string>): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

// Antigravity alone uses three spellings (`CommandLine` on the call,
// `command_line` on updates, `commandLine` in results).
const COMMAND_KEYS = ["command", "commandLine", "CommandLine", "command_line", "cmd"];
const CWD_KEYS = ["cwd", "Cwd", "workingDir", "working_dir", "WorkingDirectory"];
const OUTPUT_KEYS = ["aggregatedOutput", "combinedOutput", "combined_output", "output", "stdout"];
const EXIT_CODE_KEYS = ["exitCode", "exit_code"];

/**
 * The command, cwd, output and exit code of a shell tool call in the shape
 * Codex reports them (`data.item`), so the timeline shows exit codes the
 * same way for every agent.
 */
function commandExecutionItem(
  rawInput: unknown,
  rawOutput: unknown,
  command: string | undefined,
): Record<string, unknown> | undefined {
  const input = isRecord(rawInput) ? rawInput : {};
  const output = isRecord(rawOutput) ? rawOutput : {};
  const cwd = firstField(input, CWD_KEYS) ?? firstField(output, CWD_KEYS);
  const aggregatedOutput =
    firstField(output, OUTPUT_KEYS) ?? (typeof rawOutput === "string" ? rawOutput : undefined);
  const exitCode = firstField(output, EXIT_CODE_KEYS);
  const item = {
    ...(command ? { command } : {}),
    ...(typeof cwd === "string" && cwd.trim() ? { cwd: cwd.trim() } : {}),
    ...(typeof aggregatedOutput === "string" ? { aggregatedOutput } : {}),
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
  };
  return Object.keys(item).length > 0 ? item : undefined;
}

function extractToolCallCommand(rawInput: unknown, title: string | undefined): string | undefined {
  if (isRecord(rawInput)) {
    const directCommand = normalizeCommandValue(firstField(rawInput, COMMAND_KEYS));
    if (directCommand) {
      return directCommand;
    }
    const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
    const args = normalizeCommandValue(rawInput.args);
    if (executable && args) {
      return `${executable} ${args}`;
    }
    if (executable) {
      return executable;
    }
  }
  return extractCommandFromTitle(title);
}

function extractTextContentFromToolCallContent(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): string | undefined {
  if (!content) return undefined;
  const chunks = content
    .map((entry) => {
      if (entry.type !== "content") {
        return undefined;
      }
      const nestedContent = entry.content;
      if (nestedContent.type !== "text") {
        return undefined;
      }
      return nestedContent.text.trim().length > 0 ? nestedContent.text.trim() : undefined;
    })
    .filter((entry): entry is string => entry !== undefined);
  return chunks.length > 0 ? chunks.join("\n") : undefined;
}

function normalizeToolKind(kind: unknown): string | undefined {
  return typeof kind === "string" && kind.trim().length > 0 ? kind.trim() : undefined;
}

function canonicalItemTypeFromAcpToolKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

/**
 * A tool call's state from one report of it, named and described the way
 * the core shows every call. Also how a descriptor's `normalizeToolCall`
 * rebuilds a call it stops retyping, so no earlier label stays on it.
 */
export function makeToolCallState(
  input: {
    readonly toolCallId: string;
    readonly title?: string | null | undefined;
    readonly kind?: EffectAcpSchema.ToolKind | null | undefined;
    readonly status?: EffectAcpSchema.ToolCallStatus | null | undefined;
    readonly rawInput?: unknown;
    readonly rawOutput?: unknown;
    readonly content?: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined;
    readonly locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation> | null | undefined;
  },
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  const toolCallId = input.toolCallId.trim();
  if (!toolCallId) {
    return undefined;
  }
  const title = input.title?.trim() || undefined;
  const command = extractToolCallCommand(input.rawInput, title);
  const textContent = extractTextContentFromToolCallContent(input.content);
  const normalizedTitle =
    title && title.toLowerCase() !== "terminal" && title.toLowerCase() !== "tool call"
      ? title
      : undefined;
  const data: Record<string, unknown> = { toolCallId };
  const kind = normalizeToolKind(input.kind);
  if (kind) {
    data.kind = kind;
  }
  if (command) {
    data.command = command;
  }
  if (input.rawInput !== undefined) {
    data.rawInput = input.rawInput;
  }
  if (input.rawOutput !== undefined) {
    data.rawOutput = input.rawOutput;
  }
  if (input.content !== undefined) {
    data.content = input.content;
  }
  if (input.locations !== undefined) {
    data.locations = input.locations;
  }
  if (kind === "execute") {
    const item = commandExecutionItem(input.rawInput, input.rawOutput, command);
    if (item) data.item = item;
  }
  const fallbackDetail = command ?? normalizedTitle ?? textContent;
  const hasPresentationSeed =
    title !== undefined ||
    kind !== undefined ||
    command !== undefined ||
    normalizedTitle !== undefined ||
    textContent !== undefined;
  const presentation = hasPresentationSeed
    ? deriveToolActivityPresentation({
        itemType: canonicalItemTypeFromAcpToolKind(kind),
        title,
        detail: fallbackDetail,
        data,
        fallbackSummary: title ?? "Tool",
      })
    : undefined;
  const status = normalizeToolCallStatus(input.status, options?.fallbackStatus);
  return {
    toolCallId,
    ...(kind ? { kind } : {}),
    ...(presentation?.summary ? { title: presentation.summary } : {}),
    ...(normalizedTitle !== undefined ? { named: true as const } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(presentation?.detail ? { detail: presentation.detail } : {}),
    data,
  };
}

function parseTypedToolCallState(
  event: AcpToolCallUpdate,
  options?: {
    readonly fallbackStatus?: "pending" | "inProgress" | "completed" | "failed";
  },
): AcpToolCallState | undefined {
  return makeToolCallState(
    {
      toolCallId: event.toolCallId,
      title: event.title,
      kind: event.kind,
      status: event.status,
      rawInput: event.rawInput,
      rawOutput: event.rawOutput,
      content: event.content,
      locations: event.locations,
    },
    options,
  );
}

/**
 * Later updates override earlier ones field by field. A shell call's
 * `item` is rebuilt from the merged input and output: a result often names
 * neither the kind nor the command (Antigravity's completion does not).
 */
function mergeToolCallData(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
  kind: string | undefined,
  command: string | undefined,
): Record<string, unknown> {
  const data: Record<string, unknown> = { ...previous, ...next };
  if (kind === "execute") {
    const item = {
      ...(isRecord(previous?.item) ? previous.item : {}),
      ...commandExecutionItem(data.rawInput, data.rawOutput, command),
    };
    if (Object.keys(item).length > 0) data.item = item;
  }
  return data;
}

export function mergeToolCallState(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): AcpToolCallState {
  const nextKind = typeof next.data.kind === "string" ? next.data.kind : undefined;
  const kind = nextKind ?? previous?.kind;
  // A title made up for an update that named nothing never replaces the
  // agent's own name for the call.
  const title =
    previous?.named === true && next.named !== true
      ? previous.title
      : (next.title ?? previous?.title);
  const named = previous?.named === true || next.named === true;
  const status = next.status ?? previous?.status;
  const command = next.command ?? previous?.command;
  const detail = next.detail ?? previous?.detail;
  const mcpCallMode = next.mcpCallMode ?? previous?.mcpCallMode;
  return {
    toolCallId: next.toolCallId,
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(named ? { named: true as const } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(detail ? { detail } : {}),
    ...(mcpCallMode ? { mcpCallMode } : {}),
    data: mergeToolCallData(previous?.data, next.data, kind, command),
  };
}

/** The paths an edit's ACP `diff` content touches, for naming it in an approval. */
function diffContentPaths(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): ReadonlyArray<string> {
  return (content ?? []).flatMap((entry) =>
    entry.type === "diff" && entry.path.trim() ? [entry.path.trim()] : [],
  );
}

/**
 * A permission request as the approval shows it. ACP lets the request carry
 * only part of the call (its id, say), so it is read on top of what the
 * session already knows of the call (`known`, its updates merged): a command
 * an earlier update named is never left out of the approval.
 */
export function parsePermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
  known?: AcpToolCallState,
): AcpPermissionRequest {
  const fromRequest = makeToolCallState(
    {
      toolCallId: params.toolCall.toolCallId,
      title: params.toolCall.title,
      kind: params.toolCall.kind,
      status: params.toolCall.status,
      rawInput: params.toolCall.rawInput,
      rawOutput: params.toolCall.rawOutput,
      content: params.toolCall.content,
      locations: params.toolCall.locations,
    },
    { fallbackStatus: "pending" },
  );
  const toolCall =
    known !== undefined && fromRequest !== undefined
      ? mergeToolCallState(known, fromRequest)
      : (fromRequest ?? known);
  return describePermissionRequest(params, toolCall);
}

/**
 * What a tool call would do, as text that changes whenever that does: its
 * kind and row type, its command, the paths it names, its input, and an
 * edit's old and new text. An approval is tied to this, not to how the call
 * reads: an edit whose replacement text changed is a different edit even
 * when its title and path are the same.
 */
export function toolCallSubstance(toolCall: AcpToolCallState | undefined): string {
  if (toolCall === undefined) return "";
  const { content, locations, rawInput, autoReview } = toolCall.data;
  const changes = Array.isArray(content)
    ? content.flatMap((entry) =>
        isRecord(entry) && entry.type === "diff"
          ? [{ path: entry.path, oldText: entry.oldText ?? null, newText: entry.newText }]
          : [],
      )
    : [];
  const paths = Array.isArray(locations)
    ? locations.flatMap((entry) => (isRecord(entry) ? [entry.path] : []))
    : [];
  return JSON.stringify([
    toolCall.kind ?? null,
    toolCall.itemType ?? null,
    toolCall.command ?? null,
    paths,
    changes,
    rawInput ?? null,
    autoReview ?? null,
  ]);
}

/** The kind and words of an approval for this call, as far as it is known. */
export function describePermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
  toolCall: AcpToolCallState | undefined,
): AcpPermissionRequest {
  const kind = normalizeToolKind(params.toolCall.kind) ?? toolCall?.kind ?? "unknown";
  // An edit is named by the files it changes, not its generic title.
  const content = toolCall?.data.content;
  const editedPaths = Array.isArray(content)
    ? diffContentPaths(content as ReadonlyArray<EffectAcpSchema.ToolCallContent>)
    : [];
  const detail =
    toolCall?.command ??
    (editedPaths.length > 0 ? editedPaths.join(", ") : undefined) ??
    toolCall?.title ??
    toolCall?.detail ??
    (typeof params.sessionId === "string" ? `Session ${params.sessionId}` : undefined);
  return {
    kind,
    ...(detail ? { detail } : {}),
    ...(toolCall ? { toolCall } : {}),
  };
}

function sessionInfoStatusMessage(update: { readonly _meta?: unknown }): string | undefined {
  const meta = update._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const fx = (meta as Record<string, unknown>).fx;
  if (typeof fx !== "object" || fx === null) return undefined;
  const recovery = (fx as Record<string, unknown>).modelResponseRecovery;
  if (typeof recovery !== "object" || recovery === null) return undefined;
  const message = (recovery as Record<string, unknown>).message;
  return typeof message === "string" && message.trim().length > 0 ? message.trim() : undefined;
}

function appendSuggestionSegment(
  current: string,
  next: string,
  options?: { readonly separateLeadingPunctuation?: boolean },
): string {
  if (current.length === 0) return next;
  if (next.length === 0) return current;
  const endsWithWhitespaceOrOpen = /(?:\s|[([{])$/u.test(current);
  const startsWithWhitespaceOrClose =
    options?.separateLeadingPunctuation === false
      ? /^\s/u.test(next)
      : /^(?:\s|[,.;:!?)\]}])/u.test(next);
  const needsSpace = !endsWithWhitespaceOrOpen && !startsWithWhitespaceOrClose;
  return needsSpace ? `${current} ${next}` : `${current}${next}`;
}

/**
 * Extracts the highest-ranked usable plain-text suggestion from an ACP
 * `prompt_suggestions_update` list, or `null` when the list is empty or no
 * entry can be offered in Threadlines' single-line composer hint.
 *
 * Accepts the baseline `text` and `resource_link` content blocks covered by
 * `clientCapabilities.session.promptSuggestions: {}`, skipping entries that
 * contain unadvertised block types (`image`, `audio`, `resource`) or carry no
 * text.
 */
export type AcpPromptSuggestionFilterReason =
  | PromptSuggestionFilterReason
  | "unsupported-block"
  | "empty-prompt";

export function inspectAcpPromptSuggestions(
  suggestions: ReadonlyArray<EffectAcpSchema.PromptSuggestion>,
): {
  readonly suggestion: string | null;
  readonly filterReason?: AcpPromptSuggestionFilterReason;
} {
  let firstFilterReason: AcpPromptSuggestionFilterReason | undefined;
  for (const entry of suggestions) {
    let rendered = "";
    let hasText = false;
    let supported = true;
    let previousWasResourceLink = false;
    for (const block of entry.prompt) {
      if (block.type === "text") {
        if (block.text.trim().length > 0) hasText = true;
        rendered = previousWasResourceLink
          ? appendSuggestionSegment(rendered, block.text)
          : `${rendered}${block.text}`;
        if (block.text.length > 0) {
          previousWasResourceLink = false;
        }
        continue;
      }
      if (block.type === "resource_link") {
        const label = block.name.trim() || block.title?.trim() || block.uri.trim();
        if (label.length > 0) {
          rendered = appendSuggestionSegment(rendered, label, {
            separateLeadingPunctuation: false,
          });
          previousWasResourceLink = true;
        }
        continue;
      }
      supported = false;
      break;
    }
    if (!supported) {
      firstFilterReason ??= "unsupported-block";
      continue;
    }
    if (!hasText) {
      firstFilterReason ??= "empty-prompt";
      continue;
    }
    const inspected = inspectPromptSuggestion(rendered);
    if (inspected.accepted) {
      return { suggestion: inspected.suggestion };
    }
    firstFilterReason ??= inspected.reason;
  }
  return {
    suggestion: null,
    ...(firstFilterReason !== undefined ? { filterReason: firstFilterReason } : {}),
  };
}

export function extractAcpPromptSuggestion(
  suggestions: ReadonlyArray<EffectAcpSchema.PromptSuggestion>,
): string | null {
  return inspectAcpPromptSuggestions(suggestions).suggestion;
}

export function parseSessionUpdateEvent(params: EffectAcpSchema.SessionNotification): {
  readonly modeId?: string;
  readonly events: ReadonlyArray<AcpParsedSessionEvent>;
} {
  const upd = params.update;
  const events: Array<AcpParsedSessionEvent> = [];
  let modeId: string | undefined;

  switch (upd.sessionUpdate) {
    case "current_mode_update": {
      modeId = upd.currentModeId.trim();
      if (modeId) {
        events.push({
          _tag: "ModeChanged",
          modeId,
        });
      }
      break;
    }
    case "plan": {
      const plan = upd.entries.map((entry, index) => ({
        step: entry.content.trim().length > 0 ? entry.content.trim() : `Step ${index + 1}`,
        status: normalizePlanStepStatus(entry.status),
      }));
      if (plan.length > 0) {
        events.push({
          _tag: "PlanUpdated",
          payload: {
            plan,
          },
          rawPayload: params,
        });
      }
      break;
    }
    case "tool_call": {
      const toolCall = parseTypedToolCallState(upd, {
        fallbackStatus: "pending",
      });
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: params,
        });
      }
      break;
    }
    case "tool_call_update": {
      const toolCall = parseTypedToolCallState(upd);
      if (toolCall) {
        events.push({
          _tag: "ToolCallUpdated",
          toolCall,
          rawPayload: params,
        });
      }
      break;
    }
    case "agent_message_chunk": {
      if (upd.content.type === "text" && upd.content.text.length > 0) {
        events.push({
          _tag: "ContentDelta",
          text: upd.content.text,
          rawPayload: params,
        });
      }
      break;
    }
    case "agent_thought_chunk": {
      if (upd.content.type === "text" && upd.content.text.length > 0) {
        events.push({
          _tag: "ReasoningDelta",
          text: upd.content.text,
          rawPayload: params,
        });
      }
      break;
    }
    case "session_info_update": {
      if (upd.title !== undefined)
        events.push({ _tag: "SessionTitle", title: upd.title?.trim() || null });
      // fx reports mid-turn model recovery (rate limits, retries) through
      // vendor metadata here; without it a retried turn looks like a hang
      // and an exhausted retry looks like a model refusal.
      const message = sessionInfoStatusMessage(upd);
      if (message) {
        events.push({ _tag: "SessionStatus", message });
      }
      break;
    }
    case "usage_update": {
      const isCount = (value: number) => Number.isInteger(value) && value >= 0;
      if (isCount(upd.used)) {
        events.push({
          _tag: "ContextUsage",
          usedTokens: upd.used,
          ...(isCount(upd.size) && upd.size > 0 ? { maxTokens: upd.size } : {}),
        });
      }
      // Only dollars: the usage page adds costs up, and has no exchange rate.
      const cost = upd.cost;
      if (
        cost &&
        cost.currency.trim().toUpperCase() === "USD" &&
        Number.isFinite(cost.amount) &&
        cost.amount >= 0
      ) {
        events.push({ _tag: "SessionCost", totalUsd: cost.amount });
      }
      break;
    }
    case "available_commands_update": {
      events.push({
        _tag: "AvailableCommandsUpdated",
        commands: cleanSlashCommands(upd.availableCommands),
      });
      break;
    }
    case "compaction_update": {
      const status = normalizeAcpCompactionStatus(upd.status);
      const clearSummary =
        upd.summary === null || (Array.isArray(upd.summary) && upd.summary.length === 0);
      const replaceSummary =
        !clearSummary && Array.isArray(upd.summary)
          ? extractAcpContentBlocksText(upd.summary)
          : undefined;
      const clearError = upd.error === null;
      const error =
        typeof upd.error === "string" && upd.error.trim().length > 0
          ? upd.error.trim().slice(0, ACP_COMPACTION_ERROR_MAX_CHARS)
          : undefined;
      const patch: AcpCompactionPatch = {
        ...(clearSummary ? { clearSummary: true } : {}),
        ...(replaceSummary !== undefined ? { replaceSummary } : {}),
        ...(clearError ? { clearError: true } : {}),
        ...(error !== undefined ? { error } : {}),
      };
      events.push({
        _tag: "CompactionUpdated",
        compaction: mergeCompactionState(
          undefined,
          { compactionId: upd.compactionId, status },
          patch,
        ),
        patch,
        rawPayload: params,
      });
      break;
    }
    case "compaction_summary_chunk": {
      const appendSummary = extractAcpContentBlockText(upd.content);
      const patch: AcpCompactionPatch = {
        isSummaryChunk: true,
        appendSummary,
      };
      events.push({
        _tag: "CompactionUpdated",
        compaction: mergeCompactionState(
          undefined,
          { compactionId: upd.compactionId, status: "inProgress" },
          patch,
        ),
        patch,
        rawPayload: params,
      });
      break;
    }
    case "prompt_suggestions_update": {
      const inspected = inspectAcpPromptSuggestions(upd.suggestions);
      events.push({
        _tag: "PromptSuggestionsUpdated",
        suggestion: inspected.suggestion,
        explicitWithdrawal: upd.suggestions.length === 0,
        ...(inspected.filterReason !== undefined ? { filterReason: inspected.filterReason } : {}),
        rawPayload: params,
      });
      break;
    }
    default:
      break;
  }

  return { ...(modeId !== undefined ? { modeId } : {}), events };
}

/** Two prompts' `usage` as one, for a turn that took more than one prompt. */
export function addPromptUsage(
  first: EffectAcpSchema.Usage | null | undefined,
  second: EffectAcpSchema.Usage | null | undefined,
): EffectAcpSchema.Usage | null | undefined {
  if (!first || !second) return first ?? second;
  const total: Record<string, unknown> = { ...first };
  for (const [key, value] of Object.entries(second)) {
    const before = total[key];
    if (typeof value === "number") total[key] = typeof before === "number" ? before + value : value;
  }
  return total as EffectAcpSchema.Usage;
}

/**
 * A turn's token counts from the `usage` an agent puts on its
 * `session/prompt` result, in the usage page's terms, or `null` when it
 * reported none.
 *
 * Read as a turn's own spend, the way fx reports it. `inputTokens` is taken to
 * include the cached part, as OpenAI-style counts do (fx's does). An agent
 * that counts it apart is undercounted by the clamp, never double counted,
 * where the other reading would count every cached token twice for the rest.
 * Reasoning sits inside output.
 * fx names its cache and reasoning counts its own way; both spellings are read.
 */
export function acpTurnUsageTotals(
  usage: EffectAcpSchema.Usage | null | undefined,
): UsageTokenTotals | null {
  if (!usage) return null;
  const count = (value: number | null | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  const outputTokens = count(usage.outputTokens);
  const cachedInputTokens = count(usage.cachedReadTokens ?? usage.cacheReadTokens);
  const cacheCreationTokens = count(usage.cachedWriteTokens ?? usage.cacheWriteTokens);
  const inputTokens =
    usage.inputTokens !== undefined
      ? count(usage.inputTokens)
      : Math.max(0, count(usage.totalTokens) - outputTokens);
  const totals: UsageTokenTotals = {
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, count(usage.thoughtTokens ?? usage.reasoningTokens)),
  };
  const any =
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens;
  return any > 0 ? totals : null;
}

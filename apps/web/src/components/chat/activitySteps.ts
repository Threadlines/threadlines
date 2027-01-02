/**
 * Plain-language activity steps: everything an agent does between the things it
 * says, in words a person reads rather than the calls a machine made. The chat
 * and the Agents tab both map their own records into steps here, so a step reads
 * the same wherever it shows up:
 *
 * - looking around (reads, searches, lookups) folds into one summary sentence;
 * - edits, check results, failures, and commands that change something get a
 *   line of their own;
 * - whatever is running right now becomes the live label;
 * - the stretch the agent is still on shows its newest steps as they land,
 *   looking around included, and folds once the agent moves on.
 *
 * Claude writes a plain label for each shell command it runs; when a provider
 * does not (Codex), the label is read off the command itself. The exact call
 * stays one click away in `detail`.
 */
import {
  COMPACT_DISPATCH_MCP_SERVERS,
  COMPACT_DISPATCH_TOOL_CALL,
  COMPACT_DISPATCH_TOOL_HELP,
  KNOWN_MCP_BRAND_WORDS,
} from "@threadlines/shared/threadlinesMcpTools";
import { isRoomAgentKey, isValidParticipantId } from "@threadlines/shared/threadParticipants";

import type { ScopedThreadRef } from "@threadlines/contracts";
import type { ApprovalWait, WorkLogEntry, WorkLogStepBlock } from "../../session-logic";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { type RoomAgentNames, roomAgentNameByKey } from "../../rooms";
import type { ScheduleChangeTool } from "../scheduled/scheduled.logic";
import {
  basePhrase,
  blockedPhrase,
  capitalize,
  conjugateImperativePhrase,
  countWord,
  describeAgentLabel,
  failedPhrase,
  joinWords,
  looksLikePath,
  lowerFirst,
  pathBasename,
  phrase,
  searchPhrase,
  textSearchPhrase,
  toolTitleText,
  truncate,
  urlLabel,
  type Phrase,
} from "./activityWording";
import {
  checkScope,
  setupOf,
  standingCheckResults,
  unfinishedCheckRuns,
  type CheckResult,
} from "./checkScope";
import { checkVerdict, endsInEmptySearch } from "./checkVerdict";
import {
  analyzeShellCommand,
  checkKindsOfKey,
  checksAsRun,
  checkResultLabel,
  checkWords,
  failedChecksInOutput,
  firstFailureLine,
  unfinishedCheckLabel,
  type CheckKind,
} from "./shellCommands";

/** How the summary sentence counts a step that folds into it. */
export type ActivityTally =
  | "read"
  | "search"
  | "list"
  | "git"
  | "github"
  | "web"
  | "fetch"
  | "browser"
  | "plan"
  | "background"
  | "tool";

export interface ActivityTallyMark {
  readonly tally: ActivityTally;
  /** The file a read names, so a lone read can say which file. */
  readonly subject?: string | undefined;
}

export type ActivityIcon =
  | "read"
  | "search"
  | "list"
  | "git"
  | "web"
  | "browser"
  | "edit"
  | "check"
  | "command"
  | "tool"
  | "image"
  | "agent"
  | "clock"
  | "question"
  | "thinking"
  | "info"
  | "warning"
  | "error";

export type ActivityTone = "neutral" | "pass" | "fail" | "warning";

export interface ActivityStepFile {
  readonly path: string;
  readonly additions: number | null;
  readonly deletions: number | null;
}

/** The exact call behind a step, shown when the reader opens it. */
export interface ActivityStepDetail {
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly webLinks?: WorkLogEntry["webLinks"];
  /** The shell command as it ran. */
  readonly command?: string | undefined;
  /** Any other call, in words: `Read apps/web/src/main.tsx`. */
  readonly call?: string | undefined;
  readonly output?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly files?: ReadonlyArray<ActivityStepFile> | undefined;
}

export interface ActivityStep {
  readonly retryKey?: string;
  readonly id: string;
  /** Looking around: folds into the group's summary sentence instead of
   *  taking a line of its own. */
  readonly routine: boolean;
  /** What the summary sentence counts this step as. Empty means the step is
   *  listed when the summary is opened but not counted in it. */
  readonly tallies: ReadonlyArray<ActivityTallyMark>;
  readonly icon: ActivityIcon;
  readonly tone: ActivityTone;
  /** Settled wording: "Read service.ts", "12 tests passed". */
  readonly label: string;
  /** In-progress wording for the live line: "Reading service.ts". */
  readonly liveLabel: string;
  readonly running: boolean;
  readonly diff: { readonly additions: number; readonly deletions: number } | null;
  /** A second line worth showing without a click: a failure's first error
   *  line, a warning's detail, the question an agent asked. */
  readonly note: string | null;
  readonly durationMs: number | null;
  readonly detail: ActivityStepDetail;
  /** Identifies which check a verification step ran, so a rerun of the same
   *  check replaces the earlier result in a turn's summary. */
  readonly checkKey: string | null;
  /** How that check ended, and what it covered. */
  readonly checkResult?: CheckResult;
}

// ---------------------------------------------------------------------------
// Steps from the conversation's work log
// ---------------------------------------------------------------------------

export interface ActivityStepOptions {
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly workspaceRoot?: string | undefined;
  /** Diff stats for an edit, when the caller has a better source than the
   *  entry's own (the turn's checkpoint diff). */
  readonly diff?: { readonly additions: number; readonly deletions: number } | null | undefined;
  /** What the room calls each agent, to name the one a room tool call is
   *  aimed at. Null or absent outside a room. */
  readonly roomAgentNames?: RoomAgentNames | null | undefined;
}

/** What a step's wording takes from the place it is shown. */
type StepWordingOptions = Pick<ActivityStepOptions, "workspaceRoot" | "roomAgentNames">;

interface StepDraft {
  readonly routine: boolean;
  readonly tallies?: ReadonlyArray<ActivityTallyMark>;
  readonly icon: ActivityIcon;
  readonly tone?: ActivityTone;
  readonly label: string;
  readonly liveLabel?: string;
  readonly diff?: ActivityStep["diff"];
  readonly note?: string | null;
  readonly detail?: ActivityStepDetail;
  readonly checkResult?: CheckResult | null;
}

function finishStep(
  id: string,
  draft: StepDraft,
  timing: { readonly running: boolean; readonly durationMs: number | null },
): ActivityStep {
  return {
    id,
    routine: draft.routine,
    tallies: draft.tallies ?? [],
    icon: draft.icon,
    tone: draft.tone ?? "neutral",
    label: draft.label,
    liveLabel: draft.liveLabel ?? draft.label,
    running: timing.running,
    diff: draft.diff ?? null,
    note: draft.note ?? null,
    durationMs: timing.durationMs,
    detail: draft.detail ?? {},
    checkKey: draft.checkResult?.key ?? null,
    ...(draft.checkResult ? { checkResult: draft.checkResult } : {}),
  };
}

/**
 * A tool call's result on its step: the output one click away, and a failure
 * worded as one. A routine step that failed stays folded ("Couldn't read a.ts"
 * in the opened list); a notable one turns red with its first error line.
 * Commands, checks, and edits word their own results.
 */
function withOutcome(
  draft: StepDraft,
  outcome: { readonly failed: boolean; readonly output?: string | undefined },
): StepDraft {
  const output = outcome.output?.trim() ? outcome.output : undefined;
  const detail: ActivityStepDetail =
    output && !draft.detail?.output ? { ...draft.detail, output } : (draft.detail ?? {});
  if (!outcome.failed) {
    return { ...draft, detail };
  }
  const errorText = (output && toolFailureText(output))?.replace(/<\/?tool_use_error>/gu, "");
  return {
    ...draft,
    label: failedPhrase(phrase(draft.label, draft.liveLabel ?? draft.label), null),
    detail,
    ...(draft.routine ? {} : { tone: "fail", note: draft.note ?? firstFailureLine(errorText) }),
  };
}

/** The end of a command that ran in the background, when the chat has no step
 *  for the command itself. */
export function isBackgroundCommandEnd(entry: WorkLogEntry): boolean {
  return (
    entry.activityKind === "task.completed" &&
    entry.taskType === "local_bash" &&
    entry.subagentTask === undefined
  );
}

/** A reasoning row that says nothing beyond "Thinking". */
function isContentFreeThinking(entry: WorkLogEntry): boolean {
  const label = entry.label.trim();
  const detail = entry.detail?.trim() ?? "";
  return (
    (label === "" || /^thinking$/iu.test(label)) &&
    (detail === "" || detail === "Working through the next step")
  );
}

/** The times the steps all stood still for the user's approval, oldest first.
 *  Another step can work on while one waits, and then nothing stood still. */
export function approvalStandstills(
  entries: ReadonlyArray<WorkLogEntry>,
): ReadonlyArray<ApprovalWait> {
  // When a finished step starts or stops working or waiting.
  const changes: Array<{ at: number; working: number; waiting: number }> = [];
  for (const entry of entries) {
    const started = Date.parse(entry.createdAt);
    const finished = entry.completedAt ? Date.parse(entry.completedAt) : Number.NaN;
    if (entry.executionState === "running" || !(finished > started)) continue;
    changes.push(
      { at: started, working: 1, waiting: 0 },
      { at: finished, working: -1, waiting: 0 },
    );
    for (const [asked, answered] of entry.approvalWaits ?? []) {
      const from = Math.max(asked, started);
      const to = Math.min(answered, finished);
      if (to <= from) continue;
      changes.push({ at: from, working: -1, waiting: 1 }, { at: to, working: 1, waiting: -1 });
    }
  }
  const standstills: ApprovalWait[] = [];
  let working = 0;
  let waiting = 0;
  let since = 0;
  for (const change of changes.toSorted((a, b) => a.at - b.at)) {
    if (waiting > 0 && working === 0 && change.at > since) standstills.push([since, change.at]);
    working += change.working;
    waiting += change.waiting;
    since = change.at;
  }
  return standstills;
}

/** How long a step or a stretch of them took: the first one's start to the
 *  last finished one's end, without the time it all stood still for the user's
 *  approval. Null while nothing in it has finished. */
export function stretchDurationMs(entries: ReadonlyArray<WorkLogEntry>): number | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const started = Date.parse(entry.createdAt);
    if (Number.isFinite(started)) start = Math.min(start, started);
    const finished = entry.completedAt ? Date.parse(entry.completedAt) : Number.NaN;
    if (entry.executionState !== "running" && Number.isFinite(finished)) {
      end = Math.max(end, finished);
    }
  }
  if (end <= start) return null;
  return approvalStandstills(entries).reduce((ms, [from, to]) => ms - (to - from), end - start);
}

function displayPath(path: string, workspaceRoot: string | undefined): string {
  return formatWorkspaceRelativePath(path, workspaceRoot);
}

/** Names which check a command ran, equal across reruns of the same check. */
function checkKeyFor(analysis: ReturnType<typeof analyzeShellCommand>, command: string): string {
  // `npm test $(cat a.txt)` lost what is in the brackets, so the whole command
  // has to tell it from `npm test $(cat b.txt)`.
  const { checks, checkStatement } = analysis;
  const what = checkStatement === null || /""|…/u.test(checkStatement) ? command : checkStatement;
  return `${checks.join("+")}:${what.replace(/\s+/gu, " ").trim()}`;
}

const CHECK_CACHE_LIMIT = 5_000;
interface CommandCheck extends Pick<
  ReturnType<typeof analyzeShellCommand>,
  "checks" | "formatWrites" | "echoedExits"
> {
  readonly key: string;
  readonly scopes: CheckResult["scopes"];
  readonly setup: string;
}
const checkByCommand = new Map<string, CommandCheck | null>();

/**
 * Which check a shell command runs, or null when it runs none. Remembered by
 * the command's text: the conversation rebuilds its steps on every activity,
 * but a command's text never changes, so a long thread reads each one once.
 */
function commandCheck(command: string): CommandCheck | null {
  const cached = checkByCommand.get(command);
  if (cached !== undefined) {
    return cached;
  }
  const analysis = analyzeShellCommand(command);
  const { checks, checkRuns, formatWrites, echoedExits } = analysis;
  const check =
    checks.length > 0
      ? {
          checks,
          formatWrites,
          echoedExits,
          key: checkKeyFor(analysis, command),
          scopes: checkRuns.map((run) =>
            run.statement ? checkScope(run.check, run.statement, run.resultLost) : null,
          ),
          setup: setupOf(command),
        }
      : null;
  if (checkByCommand.size >= CHECK_CACHE_LIMIT) {
    checkByCommand.clear();
  }
  checkByCommand.set(command, check);
  return check;
}

export function commandCheckKey(command: string): string | null {
  return commandCheck(command)?.key ?? null;
}

interface CommandEnd {
  readonly failed: boolean;
  readonly exitCode: number | undefined;
}

/** Antigravity records a command that exits 1 as completed. */
function commandFailed(end: CommandEnd): boolean {
  return end.failed || (end.exitCode ?? 0) !== 0;
}

/** How the checks in a command ended, or null when it runs none. A command that
 *  ends well can still say in its output that a check failed, and one that fails
 *  can do so after its checks passed. */
export function commandCheckResult(
  input: CommandEnd & {
    readonly command: string;
    readonly cwd: string | undefined;
    readonly running?: boolean | undefined;
    readonly unfinished?: boolean | undefined;
    readonly output: string | undefined;
  },
): CheckResult | null {
  const check = commandCheck(input.command);
  if (!check) return null;
  const saidToFail = input.running ? [] : failedChecksInOutput(check, input.output);
  const ended = !input.running && !input.unfinished;
  const verdict = ended
    ? checkVerdict({ ...input, saysFailed: saidToFail.length > 0 })
    : saidToFail.length > 0
      ? "failed"
      : "unconfirmed";
  return {
    key: check.key,
    scopes: check.scopes,
    cwd: input.cwd ?? "",
    setup: check.setup,
    onlyRewrites: check.formatWrites && check.checks.join() === "format",
    verdict,
    // Something else in the command failed: "npm test && git push".
    failedElsewhere:
      verdict !== "failed" && commandFailed(input) && !endsInEmptySearch(input.command),
    ended,
    failed: verdict !== "failed" ? [] : saidToFail.length > 0 ? saidToFail : check.checks,
    saysWhich: saidToFail.length > 0,
  };
}

/** "Ran tests": what a command checked, when it hid how that ended. */
function unconfirmedCheckLabel(analysis: ReturnType<typeof analyzeShellCommand>): string {
  if (analysis.checks.join() === "format") {
    return analysis.formatWrites ? "Ran the formatter" : "Ran a formatting check";
  }
  return `Ran ${checksAsRun(analysis.checks)}`;
}

/** A shell command step: classified by what it did, worded by the agent's own
 *  label when it wrote one. */
export function commandStepDraft(input: {
  readonly command: string;
  readonly description: string | null;
  readonly failed: boolean;
  readonly output: string | undefined;
  readonly exitCode: number | undefined;
  readonly cwd?: string | undefined;
  readonly running?: boolean;
  readonly unfinished?: WorkLogEntry["unfinished"];
}): StepDraft {
  const analysis = analyzeShellCommand(input.command);
  const described = input.description ? describeAgentLabel(input.description) : null;
  const detail: ActivityStepDetail = {
    command: input.command,
    ...(input.output ? { output: input.output } : {}),
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
  };
  const result = commandCheckResult({
    command: input.command,
    cwd: input.cwd,
    failed: input.failed,
    exitCode: input.exitCode,
    running: input.running,
    unfinished: input.unfinished !== undefined,
    output: input.output,
  });
  if (result && !result.ended && result.failed.length === 0) {
    return {
      routine: false,
      // Once the chat moved on, a tick would say that it passed.
      icon: input.running ? "check" : "command",
      label: unfinishedCheckLabel(analysis.checks, input.unfinished === "stopped"),
      liveLabel: described?.live ?? analysis.phrase.live,
      detail,
      checkResult: result,
    };
  }
  if (result) {
    const labelFor = (checks: ReadonlyArray<CheckKind>) =>
      checkResultLabel(checks, result.verdict === "failed", input.output, analysis.formatWrites);
    const label =
      result.verdict === "unconfirmed"
        ? unconfirmedCheckLabel(analysis)
        : result.verdict === "failed" && result.saysWhich
          ? // "1 of 12 tests failed and lint found 2 problems"
            joinWords(
              result.failed.map((check, index) =>
                index === 0 ? labelFor([check]) : lowerFirst(labelFor([check])),
              ),
            )
          : labelFor(analysis.checks);
    const failed = result.verdict === "failed" || result.failedElsewhere;
    return {
      routine: false,
      icon: "check",
      tone: failed ? "fail" : result.verdict === "passed" ? "pass" : "neutral",
      label: result.failedElsewhere ? `${label}, but the command failed` : label,
      liveLabel: described?.live ?? analysis.phrase.live,
      note: failed ? firstFailureLine(input.output) : null,
      detail,
      checkResult: result,
    };
  }
  const wording = described ?? analysis.phrase;
  if (analysis.routine) {
    // A search that finds nothing exits non-zero; that is an answer, not a
    // failure. One that printed results found something, whatever the exit
    // code says (a second pattern or path may have come up empty). Any other
    // looking-around step that failed says so in the list.
    const onlySearches =
      analysis.tallies.length > 0 && analysis.tallies.every((mark) => mark.tally === "search");
    const label = !input.failed
      ? wording.past
      : onlySearches
        ? input.output?.trim()
          ? wording.past
          : `${wording.past} (no matches)`
        : failedPhrase(wording, input.description);
    return {
      routine: true,
      tallies: analysis.tallies,
      icon: iconForTallies(analysis.tallies),
      label,
      liveLabel: wording.live,
      detail,
    };
  }
  return {
    routine: false,
    icon: "command",
    tone: input.failed ? "fail" : "neutral",
    label: input.failed ? failedPhrase(wording, input.description) : wording.past,
    liveLabel: wording.live,
    note: input.failed ? (firstFailureLine(input.output) ?? exitCodeNote(input.exitCode)) : null,
    detail,
  };
}

function exitCodeNote(exitCode: number | undefined): string | null {
  return exitCode !== undefined && exitCode !== 0 ? `Exit code ${exitCode}` : null;
}

function iconForTallies(tallies: ReadonlyArray<ActivityTallyMark>): ActivityIcon {
  switch (tallies[0]?.tally) {
    case "read":
      return "read";
    case "search":
      return "search";
    case "list":
      return "list";
    case "git":
      return "git";
    case "github":
    case "fetch":
    case "web":
      return "web";
    case "browser":
      return "browser";
    default:
      return "command";
  }
}

const READ_ONLY_TOOL_VERBS =
  /^(?:get|list|search|read|query|fetch|find|describe|status|view|show|lookup|count|aggregate|retrieve|check|inspect|browse|snapshot)(?:_|$)/iu;

const BROWSER_TOOL_PHRASES: Readonly<Record<string, Phrase>> = {
  browser_click: phrase("Clicked on the page", "Clicking on the page"),
  browser_close_tab: phrase("Closed a browser tab", "Closing a browser tab"),
  browser_console: phrase("Checked the browser console", "Checking the browser console"),
  browser_dialog: phrase("Set the browser dialog response", "Setting the browser dialog response"),
  browser_drag: phrase("Dragged on the page", "Dragging on the page"),
  browser_evaluate: phrase("Ran a script in the page", "Running a script in the page"),
  browser_history: phrase("Navigated browser history", "Navigating browser history"),
  browser_move: phrase("Moved the pointer", "Moving the pointer"),
  browser_network: phrase("Checked browser network requests", "Checking browser network requests"),
  browser_open_tab: phrase("Opened a browser tab", "Opening a browser tab"),
  browser_press: phrase("Pressed a key in the page", "Pressing a key in the page"),
  browser_resize: phrase("Resized the page", "Resizing the page"),
  browser_recording_start: phrase("Started a browser recording", "Starting a browser recording"),
  browser_recording_stop: phrase("Saved a browser recording", "Saving a browser recording"),
  browser_screenshot: phrase("Took a screenshot", "Taking a screenshot"),
  browser_scroll: phrase("Scrolled the page", "Scrolling the page"),
  browser_select: phrase("Selected a form option", "Selecting a form option"),
  browser_select_tab: phrase("Switched browser tabs", "Switching browser tabs"),
  browser_servers: phrase("Listed local dev servers", "Listing local dev servers"),
  browser_set_appearance: phrase("Switched the page theme", "Switching the page theme"),
  browser_upload: phrase("Attached files to the page", "Attaching files to the page"),
  browser_snapshot: phrase("Read the page", "Reading the page"),
  browser_status: phrase("Checked the browser", "Checking the browser"),
  browser_tabs: phrase("Checked the browser tabs", "Checking the browser tabs"),
  browser_type: phrase("Typed into the page", "Typing into the page"),
  browser_wait_for: phrase("Waited for the page", "Waiting for the page"),
};

/**
 * Threadlines' own room tools, worded by what the agent is doing in the room
 * ("Asking GPT-6-Astra for a review"). `agent` is the agent the call names,
 * when the provider passed its arguments along. Asks, reviews and hand-offs
 * stay in view; looking around the room folds into the tallies.
 */
function roomToolDraft(
  tool: string,
  agent: string | null,
  call: ResolvedMcpCall,
): StepDraft | null {
  const who = agent ?? "another agent";
  const notable = (wording: Phrase, icon: ActivityIcon = "agent"): StepDraft => ({
    routine: false,
    icon,
    label: wording.past,
    liveLabel: wording.live,
  });
  const routine = (wording: Phrase, icon: ActivityIcon = "agent"): StepDraft => ({
    routine: true,
    tallies: [{ tally: "tool" }],
    icon,
    label: wording.past,
    liveLabel: wording.live,
  });
  switch (tool) {
    case "pr_watch":
      return notable(
        textArgument(call, "until") === "cancel"
          ? phrase("Stopped watching a pull request", "Stopping a pull request watch")
          : phrase("Watched a pull request", "Watching a pull request"),
        "clock",
      );
    case "room_ask":
      return notable(phrase(`Asked ${who}`, `Asking ${who}`));
    case "room_review":
      return notable(phrase(`Asked ${who} for a review`, `Asking ${who} for a review`));
    case "room_hand_off":
      return notable(phrase(`Handed off to ${who}`, `Handing off to ${who}`));
    case "room_invite":
      return notable(phrase("Asked to bring in another agent", "Asking to bring in another agent"));
    case "room_agents":
      return routine(phrase("Checked who's in the room", "Checking who's in the room"));
    case "room_available_agents":
      return routine(phrase("Checked which agents can join", "Checking which agents can join"));
    case "room_history":
      return routine(
        phrase("Read the room's earlier messages", "Reading the room's earlier messages"),
      );
    case "room_diff":
      return routine(phrase("Checked the changes", "Checking the changes"));
    // Child threads: the threads this thread's agent starts and steers.
    case "thread_start":
      return notable(phrase("Started threads", "Starting threads"));
    case "thread_send":
      return notable(phrase("Sent one of its threads a message", "Sending a thread a message"));
    case "thread_peer_send":
      return notable(
        phrase("Requested a message to another thread", "Requesting a message to another thread"),
      );
    case "thread_peer_inbox":
      return routine(phrase("Read quiet messages", "Reading quiet messages"));
    case "thread_stop":
      return notable(phrase("Stopped one of its threads", "Stopping a thread"));
    case "thread_wrap":
      return notable(phrase("Wrapped up its threads", "Wrapping up threads"));
    case "thread_request_action":
      return notable(phrase("Requested a thread action", "Requesting a thread action"));
    case "thread_archived":
      return routine(phrase("Checked archived threads", "Checking archived threads"));
    case "thread_agents":
      return routine(
        phrase("Checked which agents can run a thread", "Checking which agents can run a thread"),
      );
    case "thread_list":
      return routine(phrase("Checked its threads", "Checking its threads"));
    case "thread_read":
      return routine(phrase("Read another chat", "Reading another chat"));
    case "thread_search":
      return routine(phrase("Searched your chats", "Searching your chats"));
    case "thread_move":
      return notable(phrase("Moved the thread", "Moving the thread"));
    // A schedule change leaves its own record once the call finishes.
    case "schedule_create":
      return notable(phrase("Scheduled a task", "Scheduling a task"), "clock");
    case "schedule_update":
      return notable(phrase("Changed a scheduled task", "Changing a scheduled task"), "clock");
    case "schedule_delete":
      return notable(
        phrase("Asked to delete a scheduled task", "Asking to delete a scheduled task"),
        "clock",
      );
    case "schedule_list":
      return routine(
        phrase("Checked the scheduled tasks", "Checking the scheduled tasks"),
        "clock",
      );
    case "scheduled_run_finish":
      return routine(phrase("Finished the scheduled run", "Finishing the scheduled run"), "clock");
    // The app guide: an agent looking up how Threadlines works.
    case "setup_status":
      return routine(phrase("Checked worktree setup", "Checking worktree setup"));
    case "app_guide":
      return routine(
        phrase("Looked it up in the Threadlines guide", "Looking it up in the Threadlines guide"),
      );
    // Settings the agent asked to change: a card asks the user to accept.
    case "settings_change":
      return notable(phrase("Asked to change settings", "Asking to change settings"));
    case "secret_request":
      return notable(phrase("Asked for a key", "Asking for a key"));
    case "ask_choice":
      return notable(phrase("Asked you a question", "Asking you a question"), "question");
    case "project_note_read":
      return routine(phrase("Read a project note", "Reading a project note"), "read");
    case "project_note_write":
      return notable(phrase("Saved a project note", "Saving a project note"), "tool");
    case "alert_assistants":
      return routine(phrase("Alerted your assistants", "Alerting your assistants"), "info");
    case COMPACT_DISPATCH_TOOL_HELP:
      return {
        routine: true,
        icon: "tool",
        label: "Looked up tools",
        liveLabel: "Looking up tools",
      };
    case COMPACT_DISPATCH_TOOL_CALL:
      return routine(phrase("Used a tool", "Using a tool"), "tool");
    default:
      return null;
  }
}

const DEVICE_TOOL_WORDING: Readonly<Record<string, NamedToolWording>> = {
  device_list: {
    past: "Checked simulators",
    live: "Checking simulators",
    routine: true,
    icon: "list",
  },
  device_open: {
    past: "Opened a simulator",
    live: "Opening a simulator",
    routine: false,
    icon: "tool",
  },
  device_screenshot: {
    past: "Took a device screenshot",
    live: "Taking a device screenshot",
    routine: true,
    icon: "image",
  },
  device_close: {
    past: "Closed a simulator",
    live: "Closing a simulator",
    routine: false,
    icon: "tool",
  },
  device_info: {
    past: "Checked device status",
    live: "Checking device status",
    routine: true,
    icon: "read",
  },
  device_elements: {
    past: "Inspected device screen",
    live: "Inspecting device screen",
    routine: true,
    icon: "read",
  },
  device_logs: {
    past: "Read device logs",
    live: "Reading device logs",
    routine: true,
    icon: "read",
  },
  device_action: {
    past: "Changed a device setting",
    live: "Changing a device setting",
    routine: false,
    icon: "tool",
  },
};

const COMPUTER_TOOL_WORDING: Readonly<Record<string, NamedToolWording>> = {
  computer_apps: {
    past: "Checked open apps",
    live: "Checking open apps",
    routine: true,
    icon: "list",
  },
  computer_snapshot: {
    past: "Read an app window",
    live: "Reading an app window",
    routine: true,
    icon: "read",
  },
  computer_screenshot: {
    past: "Took a window screenshot",
    live: "Taking a window screenshot",
    routine: true,
    icon: "image",
  },
  computer_click: {
    past: "Clicked in an app",
    live: "Clicking in an app",
    routine: false,
    icon: "tool",
  },
  computer_type: {
    past: "Typed in an app",
    live: "Typing in an app",
    routine: false,
    icon: "tool",
  },
  computer_press: {
    past: "Pressed a key in an app",
    live: "Pressing a key in an app",
    routine: false,
    icon: "tool",
  },
  computer_drag: {
    past: "Dragged in an app",
    live: "Dragging in an app",
    routine: false,
    icon: "tool",
  },
  computer_scroll: {
    past: "Scrolled an app window",
    live: "Scrolling an app window",
    routine: true,
    icon: "tool",
  },
  computer_app: {
    past: "Controlled an app",
    live: "Controlling an app",
    routine: false,
    icon: "tool",
  },
  chrome_connect: {
    past: "Connected to a Chrome tab",
    live: "Connecting to a Chrome tab",
    routine: false,
    icon: "web",
  },
  chrome_open_tab: {
    past: "Opened a Chrome tab",
    live: "Opening a Chrome tab",
    routine: false,
    icon: "web",
  },
  chrome_navigate: {
    past: "Navigated a Chrome tab",
    live: "Navigating a Chrome tab",
    routine: false,
    icon: "web",
  },
  chrome_status: {
    past: "Checked a Chrome tab",
    live: "Checking a Chrome tab",
    routine: true,
    icon: "web",
  },
  chrome_snapshot: {
    past: "Read a Chrome tab",
    live: "Reading a Chrome tab",
    routine: true,
    icon: "web",
  },
  chrome_screenshot: {
    past: "Took a Chrome tab screenshot",
    live: "Taking a Chrome tab screenshot",
    routine: true,
    icon: "image",
  },
  chrome_click: {
    past: "Clicked in Chrome",
    live: "Clicking in Chrome",
    routine: false,
    icon: "web",
  },
  chrome_type: {
    past: "Typed in Chrome",
    live: "Typing in Chrome",
    routine: false,
    icon: "web",
  },
  chrome_press: {
    past: "Pressed a key in Chrome",
    live: "Pressing a key in Chrome",
    routine: false,
    icon: "web",
  },
  chrome_scroll: {
    past: "Scrolled in Chrome",
    live: "Scrolling in Chrome",
    routine: true,
    icon: "web",
  },
  chrome_select: {
    past: "Selected an option in Chrome",
    live: "Selecting an option in Chrome",
    routine: false,
    icon: "web",
  },
  chrome_release: {
    past: "Released a Chrome tab",
    live: "Releasing a Chrome tab",
    routine: false,
    icon: "web",
  },
};

interface ResolvedMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly args: string | null;
  readonly structuredArgs?: unknown;
  readonly callText?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatArgsPreview(args: unknown): string | null {
  if (typeof args === "string") {
    const trimmed = args.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (isRecord(args)) {
    return Object.keys(args).length > 0 ? JSON.stringify(args) : null;
  }
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Unwraps Threadlines' compact on-demand dispatcher (`tool_call({ tool,
 * arguments })`) on `threadlines_room` and `threadlines_pages` so the chat
 * words and routes the inner tool rather than showing `tool_call`.
 */
function unwrapCompactMcpCall(call: ResolvedMcpCall): ResolvedMcpCall {
  if (
    !COMPACT_DISPATCH_MCP_SERVERS.has(call.server) ||
    call.tool.toLowerCase() !== COMPACT_DISPATCH_TOOL_CALL
  ) {
    return call;
  }
  let targetTool: string | null = null;
  let innerStructuredArgs: unknown = undefined;
  let parsedPayload = false;

  if (isRecord(call.structuredArgs)) {
    parsedPayload = true;
    if (typeof call.structuredArgs.tool === "string" && call.structuredArgs.tool.trim()) {
      targetTool = call.structuredArgs.tool.trim();
    }
    if (Object.prototype.hasOwnProperty.call(call.structuredArgs, "arguments")) {
      innerStructuredArgs = call.structuredArgs.arguments;
    }
  } else if (call.args) {
    const parsed = parseJsonObject(call.args);
    if (parsed) {
      parsedPayload = true;
      if (typeof parsed.tool === "string" && parsed.tool.trim()) {
        targetTool = parsed.tool.trim();
      }
      if (Object.prototype.hasOwnProperty.call(parsed, "arguments")) {
        innerStructuredArgs = parsed.arguments;
      }
    } else {
      const jsonMatch = /"tool"\s*:\s*"([^"]+)"/u.exec(call.args);
      const kvMatch = /(?:^|\s)tool=([\w.-]+)/u.exec(call.args);
      targetTool = (jsonMatch?.[1] ?? kvMatch?.[1])?.trim() || null;
    }
  }

  if (
    !targetTool ||
    targetTool.toLowerCase() === COMPACT_DISPATCH_TOOL_CALL ||
    targetTool.toLowerCase() === COMPACT_DISPATCH_TOOL_HELP
  ) {
    return call;
  }

  const innerArgsText =
    innerStructuredArgs !== undefined
      ? formatArgsPreview(innerStructuredArgs)
      : parsedPayload
        ? null
        : call.args;
  return {
    server: call.server,
    tool: targetTool,
    args: innerArgsText,
    ...(innerStructuredArgs !== undefined ? { structuredArgs: innerStructuredArgs } : {}),
    callText: `${call.server} · ${targetTool}${innerArgsText ? `: ${innerArgsText}` : ""}`,
  };
}

function mcpCallOfEntry(entry: WorkLogEntry): ResolvedMcpCall | null {
  if (entry.mcpCall) {
    return unwrapCompactMcpCall({
      server: entry.mcpCall.server,
      tool: entry.mcpCall.tool,
      args: formatArgsPreview(entry.mcpCall.arguments),
      ...(entry.mcpCall.arguments !== undefined ? { structuredArgs: entry.mcpCall.arguments } : {}),
    });
  }
  for (const value of [entry.detail, entry.toolTitle, entry.label]) {
    const text = value?.trim();
    if (!text) continue;
    const named = /^([\w.-]+):\s*(.*)$/su.exec(text);
    const parsed =
      parseMcpCall(text) ??
      (named
        ? (() => {
            const inner = parseMcpCall(named[1]!);
            return inner ? { ...inner, args: inner.args ?? (named[2]?.trim() || null) } : null;
          })()
        : null);
    if (parsed) {
      return unwrapCompactMcpCall(parsed);
    }
  }
  return null;
}

/** What a running call last said about itself: "Scanning 3 of 10". Codex says
 *  "Working" when the tool gave no words, and Claude's ticks name a task id. */
function runningCallProgress(entry: WorkLogEntry): string | null {
  if (entry.executionState !== "running") return null;
  const text = entry.progressText?.trim() ?? "";
  return text === "" || text === "Working" || text.startsWith("task:") ? null : truncate(text, 80);
}

/**
 * The Threadlines room tool a work-log entry called (`room_ask`,
 * `thread_start`), however its provider named the call; null for anything
 * else. The chat gives some of them more than a line.
 */
export function threadlinesRoomToolOf(entry: WorkLogEntry): string | null {
  return serverToolOf(entry, "threadlines_room");
}

/** Keep the feed and timeline in agreement about which calls have a scheduled-task record. */
export function isScheduleChangeTool(tool: string | null): tool is ScheduleChangeTool {
  return tool === "schedule_create" || tool === "schedule_update" || tool === "schedule_delete";
}

/** Whether a call put a panel in the chat (isAnswerPanel) that its step only
 *  mentions: a page, a theme offer or a tool's app. */
export function showsPanel(entry: WorkLogEntry): boolean {
  if (entry.mcpApp !== undefined) return true;
  const tool = serverToolOf(entry, "threadlines_pages");
  return tool === "show_page" || tool === "show_theme";
}

function serverToolOf(entry: WorkLogEntry, server: string): string | null {
  if (
    entry.itemType !== undefined &&
    entry.itemType !== "mcp_tool_call" &&
    entry.itemType !== "dynamic_tool_call"
  ) {
    return null;
  }
  const call = mcpCallOfEntry(entry);
  return call?.server === server ? call.tool.toLowerCase() : null;
}

/** One text argument, as the call wrote it, from structured arguments or its
 *  argument preview (`agent=GPT-6-Astra 2 text=…` or
 *  `{"agent":"GPT-6-Astra 2",…}`). */
function textArgument(
  call: Pick<ResolvedMcpCall, "args" | "structuredArgs">,
  key: "agent" | "search" | "view" | "until",
): string | null {
  const structured = isRecord(call.structuredArgs) ? call.structuredArgs[key] : undefined;
  if (typeof structured === "string") {
    return structured.trim() || null;
  }
  const args = call.args;
  if (!args) return null;
  const parsed = parseJsonObject(args);
  const named = parsed?.[key];
  if (typeof named === "string") {
    return named.trim() || null;
  }
  // A JSON preview is read by its key, so `agent=` inside the request text
  // cannot stand in for the agent.
  const match = args.trimStart().startsWith("{")
    ? new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "u").exec(args)
    : new RegExp(`(?:^|\\s)${key}=(.+?)(?=\\s+\\w+=|$)`, "su").exec(args);
  return match ? match[1]!.trim() || null : null;
}

function urlArgument(call: Pick<ResolvedMcpCall, "args" | "structuredArgs">): string | null {
  if (isRecord(call.structuredArgs) && typeof call.structuredArgs.url === "string") {
    return call.structuredArgs.url.trim() || null;
  }
  const args = call.args;
  if (!args) return null;
  const parsed = parseJsonObject(args);
  if (parsed && typeof parsed.url === "string") {
    return parsed.url.trim() || null;
  }
  const match = args.trimStart().startsWith("{")
    ? /"url"\s*:\s*"([^"]+)"/u.exec(args)
    : /(?:^|\s)url=(\S+)/u.exec(args);
  return match ? match[1]!.trim() || null : null;
}

/**
 * The agent a room tool call is aimed at, in words. A call may give the
 * agent's key instead of a name (room_agents lists both): a key means one
 * agent for good, so it reads as the room's name for that agent, and goes
 * unnamed where the room cannot place it rather than showing an id. A name
 * stays as the call wrote it. The room may have changed since, and matching
 * the name again could land on a different agent.
 */
function roomToolAgent(
  call: Pick<ResolvedMcpCall, "args" | "structuredArgs">,
  roomAgentNames: ActivityStepOptions["roomAgentNames"],
): string | null {
  const args = isRecord(call.structuredArgs)
    ? call.structuredArgs
    : parseJsonObject(call.args ?? "");
  if (Array.isArray(args?.agents)) {
    const names = args.agents.slice(0, 3).flatMap((agent) => {
      if (typeof agent !== "string") return [];
      const name = roomToolAgent({ structuredArgs: { agent }, args: null }, roomAgentNames);
      return name ? [name] : [];
    });
    return names.length ? joinWords(names) : null;
  }
  const named = textArgument(call, "agent");
  if (named === null) return null;
  // An id in quotes or before a stray comma is still an id to whoever reads
  // it. Only an id is read that loosely: "primary!" can be an agent's name.
  const bare = named.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  const key = isValidParticipantId(bare) ? bare : named;
  const name = isRoomAgentKey(key) ? roomAgentNameByKey(roomAgentNames, key) : named;
  return name === null ? null : truncate(name, 40);
}

const ACRONYM_WORDS: Readonly<Record<string, string>> = {
  api: "API",
  apis: "APIs",
  css: "CSS",
  html: "HTML",
  http: "HTTP",
  https: "HTTPS",
  id: "ID",
  ids: "IDs",
  json: "JSON",
  mcp: "MCP",
  pr: "PR",
  prs: "PRs",
  sql: "SQL",
  url: "URL",
  urls: "URLs",
  vscode: "VS Code",
};

function words(identifier: string): string {
  return identifier
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim()
    .toLowerCase();
}

function humanizeWords(identifier: string): string {
  const raw = words(identifier);
  if (!raw) return raw;
  return raw
    .split(/\s+/u)
    .map((word) => ACRONYM_WORDS[word] ?? word)
    .join(" ");
}

function serverLabel(server: string): string {
  const name = server
    .replace(/^claude_ai_/iu, "")
    .replace(/^plugin_[^_]+_/iu, "")
    .replace(/_mcp$/iu, "");
  const raw = words(name);
  if (!raw) return server;
  return raw
    .split(/\s+/u)
    .map((word, index) => {
      const brand = KNOWN_MCP_BRAND_WORDS[word];
      if (brand) return brand;
      return index === 0 ? capitalize(word) : word;
    })
    .join(" ");
}

function stripServerPrefix(server: string, tool: string): string {
  const serverBase = server
    .replace(/^claude_ai_/iu, "")
    .replace(/^plugin_[^_]+_/iu, "")
    .replace(/_mcp$/iu, "")
    .toLowerCase();
  const firstToken = serverBase.split(/[^a-z0-9]+/u).find((token) => token.length > 0);
  const lowerTool = tool.toLowerCase();
  for (const prefix of [serverBase, firstToken]) {
    if (
      prefix &&
      prefix.length >= 3 &&
      (lowerTool.startsWith(`${prefix}_`) || lowerTool.startsWith(`${prefix}-`)) &&
      tool.length > prefix.length + 1
    ) {
      return tool.slice(prefix.length + 1);
    }
  }
  return tool;
}

/** Threadlines' own MCP servers: the room, the browser panel, pages, commands, devices, and `threadlines` itself. */
const THREADLINES_MCP_SERVER = "threadlines(?:_room|_browser|_pages|_commands|_device)?";

/**
 * An MCP call as a provider names it: `server · tool: args` (Claude, Pi,
 * Cursor SDK, OpenCode), `MCP tool server · tool {json}` (Antigravity), or
 * `mcp__server__tool` (Claude's id) for any server. Codex (`server.tool: args`)
 * and Cursor (`server-tool: tool`) names are only read for Threadlines' own
 * servers, so free text such as `package.json` never reads as a call.
 */
function parseMcpCall(value: string): { server: string; tool: string; args: string | null } | null {
  const trimmed = value.trim();
  const withoutPrefix = trimmed.replace(/^MCP\s+tool\s+/iu, "");
  const dotted = /^([^·\r\n]+?)\s*·\s*([\w.-]+)(?::\s*(.*)|\s+(\{[\s\S]*))?$/su.exec(withoutPrefix);
  if (dotted) {
    const args = (dotted[3] ?? dotted[4])?.trim() || null;
    return { server: dotted[1]!.trim(), tool: dotted[2]!.trim(), args };
  }
  const prefixed = /^mcp__(.+?)__(.+)$/u.exec(withoutPrefix);
  if (prefixed) {
    return { server: prefixed[1]!, tool: prefixed[2]!, args: null };
  }
  const own = new RegExp(`^(${THREADLINES_MCP_SERVER})([.-])(\\w+)(?::\\s*(.*))?$`, "su").exec(
    withoutPrefix,
  );
  if (own) {
    // Cursor repeats the tool name after the colon; it carries no arguments.
    const args = own[2] === "-" ? null : own[4]?.trim() || null;
    return { server: own[1]!, tool: own[3]!, args };
  }
  return null;
}

/**
 * The live wording for a call a provider names by its tool id (or detail, when
 * the tool id alone is a dispatcher such as `tool_call`), for surfaces that
 * only have the id (an approval request, an agent's reported step). Null for
 * anything that is not an MCP call.
 */
export function mcpCallLiveLabel(name: string, detail?: string | null): string | null {
  const parsedName = parseMcpCall(name);
  const trimmedDetail = detail?.trim() ?? "";
  const parsedDetail = trimmedDetail ? parseMcpCall(trimmedDetail) : null;
  const unwrappedDetail = parsedDetail ? unwrapCompactMcpCall(parsedDetail) : null;
  let call: ResolvedMcpCall | null = parsedName;
  if (call && !call.args && unwrappedDetail) {
    const isDispatcher =
      COMPACT_DISPATCH_MCP_SERVERS.has(call.server) &&
      call.tool.toLowerCase() === COMPACT_DISPATCH_TOOL_CALL;
    const matchesSameCall =
      unwrappedDetail.server.toLowerCase() === call.server.toLowerCase() &&
      unwrappedDetail.tool.toLowerCase() === call.tool.toLowerCase();
    if (isDispatcher || matchesSameCall) {
      call = unwrappedDetail;
    }
  } else if (!call && unwrappedDetail && /^MCP\s+tool\s+/iu.test(trimmedDetail)) {
    // Only fall back to parsing `detail` alone when it explicitly marks an
    // Antigravity MCP call; arbitrary tool details containing `·` stay out.
    call = unwrappedDetail;
  }
  if (!call) return null;
  const draft = mcpDraft(unwrapCompactMcpCall(call));
  return draft.liveLabel ?? draft.label;
}

function mcpDraft(rawCall: ResolvedMcpCall, options: StepWordingOptions = {}): StepDraft {
  const call = unwrapCompactMcpCall(rawCall);
  if (call.server === "codex_apps" && call.tool.startsWith("github.")) {
    return mcpDraft(
      {
        ...call,
        server: "github",
        tool: call.tool.slice(7),
        callText:
          call.callText ?? `${call.server} · ${call.tool}${call.args ? `: ${call.args}` : ""}`,
      },
      options,
    );
  }
  const tool = call.tool.toLowerCase();
  const callText =
    call.callText ?? `${call.server} · ${call.tool}${call.args ? `: ${call.args}` : ""}`;
  if (/browser$/iu.test(call.server) || tool.startsWith("browser_")) {
    const url = urlArgument(call);
    const known =
      tool === "browser_navigate" && url
        ? phrase(`Opened ${urlLabel(url) ?? url}`, `Opening ${urlLabel(url) ?? url}`)
        : BROWSER_TOOL_PHRASES[tool];
    const wording = known ?? phrase("Used the browser", "Using the browser");
    return {
      routine: true,
      tallies: [{ tally: "browser" }],
      icon: "browser",
      label: wording.past,
      liveLabel: wording.live,
      detail: { call: callText },
    };
  }
  if (call.server === "threadlines_room") {
    // Its code search reads like any other search.
    if (tool === "room_diff" && textArgument(call, "view") === "grep") {
      const wording = textSearchPhrase(textArgument(call, "search"));
      return {
        routine: true,
        tallies: [{ tally: "search" }],
        icon: "search",
        label: wording.past,
        liveLabel: wording.live,
        detail: { call: callText },
      };
    }
    const room = roomToolDraft(tool, roomToolAgent(call, options.roomAgentNames), call);
    if (room) {
      return {
        ...room,
        detail: { call: callText },
      };
    }
  }
  if (call.server === "threadlines_device") {
    const device = DEVICE_TOOL_WORDING[tool];
    if (device) {
      return {
        routine: device.routine,
        ...(device.routine ? { tallies: [{ tally: device.tally ?? "tool" }] } : {}),
        icon: device.icon,
        label: device.past,
        liveLabel: device.live,
        detail: { call: callText },
      };
    }
  }
  if (call.server === "threadlines_computer") {
    const computer = COMPUTER_TOOL_WORDING[tool];
    const launching =
      tool === "computer_app" &&
      (isRecord(call.structuredArgs) ? call.structuredArgs : parseJsonObject(call.args ?? ""))
        ?.action === "launch";
    if (computer) {
      return {
        routine: computer.routine,
        ...(computer.routine ? { tallies: [{ tally: computer.tally ?? "tool" }] } : {}),
        icon: computer.icon,
        label: launching ? "Launched an app" : computer.past,
        liveLabel: launching ? "Launching an app" : computer.live,
        detail: { call: callText },
      };
    }
  }
  // Agent pages and themes: showing one is part of the answer; a preview is checking work.
  if (call.server === "threadlines_pages") {
    if (tool === "find_vscode_theme") {
      const wording = phrase("Looked for a VS Code theme", "Looking for a VS Code theme");
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: wording.past,
        liveLabel: wording.live,
        detail: { call: callText },
      };
    }
    if (tool === COMPACT_DISPATCH_TOOL_HELP) {
      return {
        routine: true,
        icon: "tool",
        label: "Looked up tools",
        liveLabel: "Looking up tools",
        detail: { call: callText },
      };
    }
    if (tool === COMPACT_DISPATCH_TOOL_CALL) {
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: "Used a tool",
        liveLabel: "Using a tool",
        detail: { call: callText },
      };
    }
    if (
      tool === "show_page" ||
      tool === "preview_page" ||
      tool === "show_theme" ||
      tool === "preview_theme"
    ) {
      const theme = tool === "show_theme" || tool === "preview_theme";
      const showing = tool === "show_page" || tool === "show_theme";
      const thing = theme ? "theme" : "page";
      const wording = showing
        ? theme
          ? phrase("Offered a theme", "Offering a theme")
          : phrase("Showed a page", "Showing a page")
        : phrase(`Previewed a ${thing}`, `Previewing a ${thing}`);
      return {
        routine: !showing,
        tallies: showing ? [] : [{ tally: "tool" }],
        icon: "tool",
        label: wording.past,
        liveLabel: wording.live,
        detail: { call: callText },
      };
    }
  }
  // A command card for the user: the card
  // itself shows in the chat, so the step only says it was asked.
  if (call.server === "threadlines_commands" && tool === "ask_user_to_run") {
    const wording = phrase("Asked you to run a command", "Asking you to run a command");
    return {
      routine: true,
      tallies: [],
      icon: "tool",
      label: wording.past,
      liveLabel: wording.live,
      detail: { call: callText },
    };
  }
  if (call.server === "threadlines" && tool === "mark_long_running") {
    const wording = phrase(
      "Left a command running in the background",
      "Leaving a command running in the background",
    );
    return {
      routine: true,
      tallies: [{ tally: "tool" }],
      icon: "tool",
      label: wording.past,
      liveLabel: wording.live,
      detail: { call: callText },
    };
  }
  const server = serverLabel(call.server);
  const strippedTool = stripServerPrefix(call.server, call.tool);
  const action = humanizeWords(strippedTool);
  const readOnly = READ_ONLY_TOOL_VERBS.test(strippedTool) || READ_ONLY_TOOL_VERBS.test(call.tool);
  const conjugated = action.includes(" ") ? conjugateImperativePhrase(action) : null;
  const wording = conjugated
    ? phrase(`${conjugated.past} in ${server}`, `${conjugated.live} in ${server}`)
    : phrase(`Used ${server}: ${action}`, `Using ${server}: ${action}`);
  return {
    routine: readOnly,
    tallies: readOnly ? [{ tally: "tool" }] : [],
    icon: "tool",
    label: wording.past,
    liveLabel: wording.live,
    detail: { call: callText },
  };
}

function browserReceiptDraft(detail: string | undefined): StepDraft {
  const opened = detail ? /Opened (\S+)/u.exec(detail)?.[1] : undefined;
  const where = opened ? urlLabel(opened) : null;
  const wording = where
    ? phrase(`Checked ${where} in the browser`, `Checking ${where} in the browser`)
    : phrase("Used the browser", "Using the browser");
  return {
    routine: true,
    tallies: [{ tally: "browser" }],
    icon: "browser",
    label: wording.past,
    liveLabel: wording.live,
    detail: detail ? { call: detail } : {},
  };
}

function editDraft(entry: WorkLogEntry, options: ActivityStepOptions): StepDraft {
  const files = entry.changedFiles ?? [];
  const first = files[0] ?? entry.detail ?? null;
  const name = first && looksLikePath(first) ? pathBasename(first) : null;
  const subject = name
    ? files.length > 1
      ? `${name} and ${countWord(files.length - 1, "more file")}`
      : name
    : files.length > 1
      ? countWord(files.length, "file")
      : "a file";
  const wrote = /^write$/iu.test(entry.detail?.trim() ?? "");
  const stats = entry.changedFileStats ?? [];
  const diff =
    options.diff !== undefined
      ? options.diff
      : stats.length > 0
        ? stats.reduce(
            (total, stat) => ({
              additions: total.additions + stat.additions,
              deletions: total.deletions + stat.deletions,
            }),
            { additions: 0, deletions: 0 },
          )
        : null;
  const detail: ActivityStepDetail = {
    files: files.map((path) => {
      const stat = stats.find((candidate) => pathsMatch(candidate.path, path));
      return {
        path: displayPath(path, options.workspaceRoot),
        additions: stat?.additions ?? null,
        deletions: stat?.deletions ?? null,
      };
    }),
  };
  if (entry.executionState === "failed") {
    // An edit that did not apply is the agent's to retry, not the reader's to
    // act on: it stays in the opened list, uncounted.
    return {
      routine: true,
      icon: "edit",
      label: `Couldn't edit ${subject}`,
      liveLabel: `Editing ${subject}`,
      detail,
    };
  }
  return {
    routine: false,
    icon: "edit",
    label: `${wrote ? "Wrote" : "Edited"} ${subject}`,
    liveLabel: `${wrote ? "Writing" : "Editing"} ${subject}`,
    diff: diff && (diff.additions > 0 || diff.deletions > 0) ? diff : null,
    detail,
  };
}

function pathsMatch(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value
      .replaceAll("\\", "/")
      .replace(/^\.\/+/u, "")
      .replace(/^\/+/u, "")
      .toLowerCase();
  const a = normalize(left);
  const b = normalize(right);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

function readDraft(path: string | undefined, options: ActivityStepOptions): StepDraft {
  const file = path ? pathBasename(path) : null;
  return {
    routine: true,
    tallies: [{ tally: "read", subject: file ?? undefined }],
    icon: "read",
    label: file ? `Read ${file}` : "Read a file",
    liveLabel: file ? `Reading ${file}` : "Reading a file",
    detail: path ? { call: `Read ${displayPath(path, options.workspaceRoot)}` } : {},
  };
}

function searchDraft(detail: string | undefined): StepDraft {
  const text = detail?.trim() ?? "";
  const scopeIndex = text.lastIndexOf(" in ");
  const query = scopeIndex > 0 ? text.slice(0, scopeIndex) : text;
  const wording = searchPhrase(query || null);
  return {
    routine: true,
    tallies: [{ tally: "search" }],
    icon: "search",
    label: wording.past,
    liveLabel: wording.live,
    detail: text ? { call: `Search ${text}` } : {},
  };
}

interface NamedToolWording {
  readonly past: string;
  readonly live: string;
  /** Folds into the group's summary sentence rather than standing on its own. */
  readonly routine: boolean;
  readonly icon: ActivityIcon;
  /** How a routine one counts in the summary sentence (default: a tool). */
  readonly tally?: ActivityTally;
}

/**
 * Claude's own tools that reach the chat as a bare name ("TaskStop:
 * task_id=…", or just the name in a subagent's transcript), worded the way
 * a person would say what the agent did. Setting or cancelling a check-back,
 * messaging an agent and notifying you stay in view; the rest is housekeeping.
 */
const CLAUDE_TOOL_WORDING: Readonly<Record<string, NamedToolWording>> = {
  ScheduleWakeup: {
    past: "Set a check-back",
    live: "Setting a check-back",
    routine: false,
    icon: "clock",
  },
  CronCreate: {
    past: "Scheduled a check-back",
    live: "Scheduling a check-back",
    routine: false,
    icon: "clock",
  },
  CronDelete: {
    past: "Cancelled a check-back",
    live: "Cancelling a check-back",
    routine: false,
    icon: "clock",
  },
  CronList: {
    past: "Looked at its check-backs",
    live: "Looking at its check-backs",
    routine: true,
    icon: "clock",
  },
  TaskStop: {
    past: "Stopped a background task",
    live: "Stopping a background task",
    routine: true,
    icon: "command",
  },
  Monitor: {
    past: "Started watching a command's output",
    live: "Starting to watch a command's output",
    routine: true,
    icon: "command",
  },
  SendMessage: {
    past: "Sent a message to an agent",
    live: "Sending a message to an agent",
    routine: false,
    icon: "agent",
  },
  TaskList: {
    past: "Looked at the task list",
    live: "Looking at the task list",
    routine: true,
    icon: "tool",
    tally: "plan",
  },
  TaskGet: {
    past: "Looked at the task list",
    live: "Looking at the task list",
    routine: true,
    icon: "tool",
    tally: "plan",
  },
  PushNotification: {
    past: "Sent you a notification",
    live: "Sending you a notification",
    routine: false,
    icon: "info",
  },
  LSP: {
    past: "Looked up code with the language server",
    live: "Looking up code with the language server",
    routine: true,
    icon: "search",
    tally: "search",
  },
  ListMcpResourcesTool: {
    past: "Listed what its tool servers offer",
    live: "Listing what its tool servers offer",
    routine: true,
    icon: "list",
  },
  ReadMcpResourceTool: {
    past: "Read from a tool server",
    live: "Reading from a tool server",
    routine: true,
    icon: "read",
  },
  ReadMcpResourceDirTool: {
    past: "Read from a tool server",
    live: "Reading from a tool server",
    routine: true,
    icon: "read",
  },
  WaitForMcpServers: {
    past: "Waited for its tool servers to start",
    live: "Waiting for its tool servers to start",
    routine: true,
    icon: "tool",
  },
};

/** A tool call the provider named but we have no wording for. */
function genericToolDraft(
  title: string,
  detail: string | undefined,
  options: StepWordingOptions = {},
): StepDraft {
  // Claude's generic tool calls name the tool first in their detail; a
  // subagent's transcript gives just the name.
  const wording =
    CLAUDE_TOOL_WORDING[/^([\w.-]+)/u.exec(detail?.trim() ?? "")?.[1] ?? ""] ??
    CLAUDE_TOOL_WORDING[title];
  if (wording) {
    return {
      routine: wording.routine,
      ...(wording.routine ? { tallies: [{ tally: wording.tally ?? "tool" }] } : {}),
      icon: wording.icon,
      label: wording.past,
      liveLabel: wording.live,
      detail: detail ? { call: detail } : {},
    };
  }
  const named = /^([\w.-]+):\s*(.*)$/su.exec(detail?.trim() ?? "");
  // A raw MCP id (`mcp__server__tool`, `threadlines_room-room_ask`) is never
  // shown as is.
  const rawName = (named?.[1] ?? title).trim();
  const rawMcp = rawName.includes("·") ? null : parseMcpCall(rawName);
  if (rawMcp) {
    const args = named ? named[2]!.trim() : detail?.trim();
    return mcpDraft({ ...rawMcp, args: args || null }, options);
  }
  const rawTool = (named?.[1] ?? title).trim();
  const tool = truncate(rawTool, 40);
  // A provider's placeholder title names no tool at all.
  if (/^(?:mcp[\s_]tool[\s_]call|dynamic[\s_]tool[\s_]call|tool[\s_]call|tool)$/iu.test(tool)) {
    return {
      routine: true,
      tallies: [{ tally: "tool" }],
      icon: "tool",
      label: "Used a tool",
      liveLabel: "Using a tool",
      detail: detail ? { call: detail } : {},
    };
  }
  // Some providers already title the call as a sentence ("Used context7").
  const sentence = /^used\s+(.+)$/iu.exec(tool);
  if (sentence) {
    return {
      routine: true,
      tallies: [{ tally: "tool" }],
      icon: "tool",
      label: tool,
      liveLabel: `Using ${sentence[1]}`,
      detail: detail ? { call: detail } : {},
    };
  }
  // Multi-word imperative titles ("Add swarm worker @foo", "Check swarm status")
  // conjugate directly rather than getting wrapped in "Using ...".
  if (rawTool.includes(" ")) {
    const conjugated = conjugateImperativePhrase(rawTool);
    if (conjugated) {
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: conjugated.past,
        liveLabel: conjugated.live,
        detail: detail ? { call: detail } : {},
      };
    }
  }
  // Split raw snake_case or camelCase identifiers into plain words.
  if (/^[\w.-]+$/u.test(tool) && /[_-]|[a-z0-9][A-Z]/u.test(tool)) {
    const humanized = humanizeWords(tool);
    const conjugated = humanized.includes(" ") ? conjugateImperativePhrase(humanized) : null;
    if (conjugated) {
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: conjugated.past,
        liveLabel: conjugated.live,
        detail: detail ? { call: detail } : {},
      };
    }
    return {
      routine: true,
      tallies: [{ tally: "tool" }],
      icon: "tool",
      label: `Used ${humanized}`,
      liveLabel: `Using ${humanized}`,
      detail: detail ? { call: detail } : {},
    };
  }
  return {
    routine: true,
    tallies: [{ tally: "tool" }],
    icon: "tool",
    label: `Used ${tool}`,
    liveLabel: `Using ${tool}`,
    detail: detail ? { call: detail } : {},
  };
}

function dynamicToolDraft(entry: WorkLogEntry, options: ActivityStepOptions): StepDraft {
  if (entry.mcpCall) {
    const call = mcpCallOfEntry(entry);
    if (call) {
      return mcpDraft(call, options);
    }
  }
  const title = toolTitleText(entry.toolTitle ?? entry.label);
  switch (title.toLowerCase()) {
    case "read file":
      return readDraft(entry.detail, options);
    case "search":
    case "find files":
    case "semantic search":
      return searchDraft(entry.detail);
    case "list files": {
      const folder =
        entry.detail && entry.detail.trim() !== "." ? pathBasename(entry.detail) : null;
      return {
        routine: true,
        tallies: [{ tally: "list" }],
        icon: "list",
        label: folder ? `Listed ${folder}` : "Listed files",
        liveLabel: folder ? `Listing ${folder}` : "Listing files",
        detail: entry.detail
          ? { call: `List ${displayPath(entry.detail, options.workspaceRoot)}` }
          : {},
      };
    }
    case "read lints":
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "search",
        label: "Checked lint errors",
        liveLabel: "Checking lint errors",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    case "web fetch": {
      const where = entry.detail ? urlLabel(entry.detail) : null;
      return {
        routine: true,
        tallies: [{ tally: "fetch" }],
        icon: "web",
        label: where ? `Read ${where}` : "Read a web page",
        liveLabel: where ? `Reading ${where}` : "Reading a web page",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    }
    case "tool search":
      return {
        routine: true,
        icon: "tool",
        label: "Loaded tools",
        liveLabel: "Loading tools",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    // TaskList and TaskGet, which Claude titles "Tasks".
    case "tasks":
      return genericToolDraft("TaskList", entry.detail, options);
    case "update tasks":
    case "update todos":
    case "plan":
      return {
        routine: true,
        tallies: [{ tally: "plan" }],
        icon: "tool",
        label: "Updated the plan",
        liveLabel: "Updating the plan",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    case "workflow":
      return {
        routine: false,
        icon: "tool",
        label: "Ran a workflow",
        liveLabel: "Running a workflow",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    case "script":
      return {
        routine: false,
        icon: "command",
        label: "Ran a script",
        liveLabel: "Running a script",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    case "question":
      return {
        routine: false,
        icon: "question",
        label: "Asked you a question",
        liveLabel: "Asking you a question",
        note: entry.detail ? truncate(entry.detail, 200) : null,
      };
    // Claude's own publishing tool. A publish also shows as a page in the chat.
    case "artifact":
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: "Used Claude artifacts",
        liveLabel: "Using Claude artifacts",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    case "skill": {
      const skill = entry.detail?.split(":")[0]?.trim();
      return {
        routine: true,
        tallies: [{ tally: "tool" }],
        icon: "tool",
        label: skill ? `Used the ${truncate(skill, 40)} skill` : "Used a skill",
        liveLabel: skill ? `Using the ${truncate(skill, 40)} skill` : "Using a skill",
        detail: entry.detail ? { call: entry.detail } : {},
      };
    }
    default:
      return genericToolDraft(title, entry.detail, options);
  }
}

function isCommandEntry(entry: WorkLogEntry): boolean {
  return (
    entry.itemType === "command_execution" ||
    entry.requestKind === "command" ||
    entry.command !== undefined
  );
}

function commandLikeTitle(entry: WorkLogEntry): boolean {
  return /^(?:bash|powershell|shell|command run|ran command)$/iu.test(
    toolTitleText(entry.toolTitle ?? entry.label),
  );
}

/**
 * Entries the conversation keeps quiet about entirely: the working row
 * already narrates them. Cheap enough to ask of every entry on every update,
 * unlike building the step.
 */
export function isSilentWorkLogEntry(entry: WorkLogEntry): boolean {
  return (
    Boolean(entry.providerLifecyclePhase) ||
    (entry.redactedThinking === true && entry.executionState !== "failed") ||
    entry.activityKind === "user-input.requested" ||
    entry.activityKind === "user-input.resolved" ||
    entry.activityKind === "task.progress" ||
    (entry.tone === "thinking" && isContentFreeThinking(entry))
  );
}

/**
 * One work-log entry as a step, or null for entries the conversation keeps
 * quiet about entirely (the anchor already narrates them).
 */
export function activityStepFromWorkLogEntry(
  entry: WorkLogEntry,
  options: ActivityStepOptions = {},
): ActivityStep | null {
  if (isSilentWorkLogEntry(entry)) {
    return null;
  }
  const running = entry.executionState === "running";
  const failed = entry.executionState === "failed";
  const timing = { running, durationMs: stretchDurationMs([entry]) };
  const draft = entry.blocked
    ? blockedDraft(entry, entryDraft(entry, options, false), entry.blocked)
    : entryDraft(entry, options, failed);
  const step = finishStep(entry.id, draft, timing);
  const command = entry.rawCommand ?? entry.command;
  if (
    step.icon === "command" &&
    command &&
    !entry.blocked &&
    (failed || (entry.executionState === "completed" && !entry.unfinished)) &&
    !command.endsWith("...") &&
    !command.endsWith("…")
  ) {
    return { ...step, retryKey: JSON.stringify([entry.turnId, entry.commandCwd, command]) };
  }
  return step;
}

/**
 * A step something turned down before it ran, worded from what it would have
 * done. A reviewer's block gets a line of its own, like Codex's "Auto-review
 * blocked a step", and so does what the user declined, like what they approved.
 * A guard's stays in the opened list, uncounted.
 */
function blockedDraft(
  entry: WorkLogEntry,
  natural: StepDraft,
  blocked: WorkLogStepBlock,
): StepDraft {
  const wording = phrase(natural.label, natural.liveLabel ?? natural.label);
  const detail: ActivityStepDetail = {
    ...natural.detail,
    ...(entry.outputPreview ? { output: entry.outputPreview } : {}),
  };
  if (blocked.by === "auto-mode" || blocked.by === "safety-check") {
    const what = capitalize(basePhrase(wording, entry.description ?? null) ?? natural.label);
    return {
      routine: false,
      icon: "warning",
      tone: "warning",
      label:
        blocked.by === "auto-mode" ? "Auto mode blocked a step" : "A safety check blocked a step",
      liveLabel: wording.live,
      note: blocked.reason ? `${what} (${blocked.reason})` : what,
      detail,
    };
  }
  return {
    routine: blocked.by !== "user",
    icon: natural.icon,
    label: blockedPhrase(wording, entry.description ?? null, blocked.by === "user"),
    liveLabel: wording.live,
    detail,
  };
}

function toolFailureText(text: string): string {
  const result = parseJsonObject(text);
  if (!result) return text;
  const error = isRecord(result.error_data)
    ? result.error_data
    : isRecord(result.error)
      ? result.error
      : result;
  const message = [error.message, error.detail, result.error, result.detail, result.message].find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  );
  const status = error.status ?? result.status;
  return message && typeof status !== "object" && /^[45]\d\d$/u.test(String(status))
    ? `HTTP ${String(status)}: ${message}`
    : (message ?? text);
}

function entryDraft(entry: WorkLogEntry, options: ActivityStepOptions, failed: boolean): StepDraft {
  const label = entry.label.trim();

  if (entry.authReconnect || entry.mcpAuthReconnect) {
    return {
      routine: false,
      icon: entry.authReconnect ? "error" : "warning",
      tone: entry.authReconnect ? "fail" : "warning",
      label: label || "Sign-in needed",
    };
  }

  // Codex's automatic approval review: a pass is housekeeping, a denial is
  // something the reader should see.
  if (/^auto-approved\b/iu.test(label)) {
    return {
      routine: true,
      icon: "info",
      label: "Auto-approved a step",
      detail: entry.detail ? { call: entry.detail } : {},
    };
  }
  if (/^auto-review\s+(?:denied|rejected|blocked)\b/iu.test(label)) {
    return {
      routine: false,
      icon: "warning",
      tone: "warning",
      label: "Auto-review blocked a step",
      note: entry.detail ? truncate(entry.detail, 200) : null,
      detail: entry.detail ? { output: entry.detail } : {},
    };
  }

  if (isCommandEntry(entry) && entry.command) {
    return commandStepDraft({
      command: entry.command,
      description: entry.description ?? null,
      failed,
      output: entry.outputPreview,
      exitCode: entry.exitCode,
      cwd: entry.commandCwd,
      unfinished: entry.unfinished,
      running: entry.executionState === "running",
    });
  }
  if (isCommandEntry(entry) || commandLikeTitle(entry)) {
    // A command the provider has not shown us yet (it is still starting).
    const wording = entry.description
      ? describeAgentLabel(entry.description)
      : phrase("Ran a command", "Running a command");
    return {
      routine: false,
      icon: "command",
      tone: failed ? "fail" : "neutral",
      label: failed ? failedPhrase(wording, entry.description ?? null) : wording.past,
      liveLabel: wording.live,
      note: failed ? firstFailureLine(entry.outputPreview) : null,
    };
  }

  if (entry.itemType === "file_change" || (entry.changedFiles?.length ?? 0) > 0) {
    return editDraft(entry, options);
  }

  if (entry.toolResult && threadlinesRoomToolOf(entry) === "room_review") {
    const result = parseJsonObject(entry.toolResult);
    const reviews = Array.isArray(result?.reviews) ? result.reviews : [result];
    const unavailable = reviews.filter(
      (r) =>
        isRecord(r) &&
        ["refused", "busy", "failed", "stopped", "timeout"].includes(String(r.outcome)),
    );
    if (unavailable.length) {
      const names = unavailable.flatMap((r) =>
        isRecord(r.agent) && typeof r.agent.name === "string" ? [truncate(r.agent.name, 40)] : [],
      );
      const why = unavailable
        .map((r) => r.detail)
        .filter((d): d is string => typeof d === "string")
        .join("\n");
      return {
        routine: false,
        icon: "warning",
        tone: "warning",
        label: names.length ? `${joinWords(names)} couldn't review` : "Review unavailable",
        note: why ? truncate(why, 160) : null,
        detail: { output: why },
      };
    }
  }
  const outcome = {
    failed,
    output: failed ? (entry.toolResult ?? entry.outputPreview) : entry.outputPreview,
  };

  if (entry.itemType === "image_view" || (entry.images?.length ?? 0) > 0) {
    const name = entry.detail && looksLikePath(entry.detail) ? pathBasename(entry.detail) : null;
    return withOutcome(
      {
        routine: false,
        icon: "image",
        label: name ? `Viewed ${name}` : "Viewed an image",
        liveLabel: name ? `Viewing ${name}` : "Viewing an image",
      },
      outcome,
    );
  }

  if (entry.itemType === "web_search") {
    const viewed = entry.webLinks?.find((link) => link.viewed);
    const query = entry.detail ? truncate(entry.detail, 60) : null;
    return withOutcome(
      {
        routine: true,
        tallies: [{ tally: "web" }],
        icon: "web",
        label: viewed
          ? `Opened ${new URL(viewed.url).hostname}`
          : query
            ? `Searched the web for ${query}`
            : "Searched the web",
        liveLabel: viewed
          ? `Opening ${new URL(viewed.url).hostname}`
          : query
            ? `Searching the web for ${query}`
            : "Searching the web",
        detail: {
          ...(entry.detail && !viewed ? { call: entry.detail } : {}),
          ...(entry.webLinks ? { webLinks: entry.webLinks, threadRef: options.threadRef } : {}),
        },
      },
      outcome,
    );
  }

  if (entry.toolTitle === "Browser receipt") {
    return withOutcome(browserReceiptDraft(entry.detail), outcome);
  }

  if (entry.itemType === "mcp_tool_call") {
    const call = mcpCallOfEntry(entry);
    const draft = withOutcome(
      call
        ? mcpDraft(call, options)
        : genericToolDraft(toolTitleText(entry.toolTitle ?? label), entry.detail, options),
      outcome,
    );
    const progress = runningCallProgress(entry);
    return progress === null
      ? draft
      : { ...draft, liveLabel: `${draft.liveLabel ?? draft.label} · ${progress}` };
  }

  if (entry.itemType === "dynamic_tool_call") {
    const draft = dynamicToolDraft(entry, options);
    // How the user answered a question is theirs to tell, not a result.
    return draft.icon === "question" ? draft : withOutcome(draft, outcome);
  }

  if (entry.itemType === "collab_agent_tool_call") {
    return withOutcome(
      {
        routine: false,
        icon: "agent",
        label: entry.detail
          ? `Started an agent: ${truncate(entry.detail, 80)}`
          : "Started an agent",
        liveLabel: "Starting an agent",
      },
      outcome,
    );
  }

  if (entry.activityKind === "context-compaction") {
    const isFailed = failed || entry.tone === "error" || entry.tone === "warning";
    return {
      routine: false,
      icon: isFailed ? "warning" : "info",
      ...(isFailed ? { tone: "warning" as const } : {}),
      label: truncate(label || (isFailed ? "Context compaction failed" : "Context compacted"), 120),
      liveLabel: "Compacting context",
      note: entry.detail ? truncate(entry.detail, 200) : null,
      detail: entry.detail ? { call: entry.detail } : {},
    };
  }

  // The agent did nothing wrong, but it waits for a message to go on.
  if (entry.activityKind === "provider.session.restart-interrupted") {
    return {
      routine: false,
      icon: "warning",
      tone: "warning",
      label: "Stopped when Threadlines restarted",
      note: entry.detail?.includes("Send a message to continue")
        ? "Send a message to continue."
        : entry.detail
          ? truncate(entry.detail, 200)
          : null,
      detail: entry.detail ? { output: entry.detail } : {},
    };
  }

  if (isBackgroundCommandEnd(entry) && entry.tone === "error") {
    return {
      routine: false,
      icon: "command",
      tone: "fail",
      label: "Background command failed",
      note: label ? truncate(label, 200) : null,
      detail: label ? { command: label } : {},
    };
  }

  if (entry.tone === "error" || failed) {
    return {
      routine: false,
      icon: "error",
      tone: "fail",
      label: label || "Something failed",
      note: entry.detail ? truncate(entry.detail, 200) : null,
      detail: entry.detail ? { output: entry.detail } : {},
    };
  }

  if (entry.tone === "warning") {
    return {
      routine: false,
      icon: "warning",
      tone: "warning",
      label: label || "Warning",
      note: entry.detail ? truncate(entry.detail, 200) : null,
      detail: entry.detail ? { output: entry.detail } : {},
    };
  }

  if (entry.activityKind === "turn.plan.updated") {
    return {
      routine: true,
      tallies: [{ tally: "plan" }],
      icon: "tool",
      label: "Updated the plan",
      liveLabel: "Updating the plan",
    };
  }

  // A background task the agent started finished (Claude's local shell
  // tasks). Stopped ones are housekeeping; failures took the error path above.
  if (entry.activityKind === "task.completed") {
    const stopped = /^task stopped$/iu.test(label);
    const wording = describeAgentLabel(label || "Background task");
    return {
      routine: true,
      tallies: stopped ? [] : [{ tally: "background" }],
      icon: "command",
      label: stopped ? `Stopped: ${wording.past}` : wording.past,
      liveLabel: wording.live,
    };
  }

  if (entry.tone === "thinking") {
    // A readable thought titled only "Thinking" reads as its own words.
    const genericTitle = /^(?:thinking|reasoning)$/iu.test(label);
    const text = genericTitle && entry.detail ? entry.detail : label;
    return {
      routine: true,
      icon: "thinking",
      label: truncate(withoutEmphasis(text) || "Thought it through", 120),
      liveLabel: "Thinking",
      detail: entry.detail && text !== entry.detail ? { call: entry.detail } : {},
    };
  }

  if (entry.tone === "tool") {
    return withOutcome(
      genericToolDraft(toolTitleText(entry.toolTitle ?? label), entry.detail, options),
      outcome,
    );
  }

  // A check-back the agent set came due, was skipped or ended.
  if (entry.activityKind?.startsWith("check-back.")) {
    return { routine: false, icon: "clock", label: truncate(label, 120) };
  }

  return {
    routine: false,
    icon: "info",
    label: truncate(label || "Update", 120),
    note: entry.detail ? truncate(entry.detail, 200) : null,
  };
}

// ---------------------------------------------------------------------------
// Steps from a provider's stored agent transcript (the Agents tab)
// ---------------------------------------------------------------------------

export interface TranscriptToolCall {
  readonly id: string;
  /** The provider's tool name: `Read`, `Bash`, `mcp__server__tool`,
   *  `shell_command`. */
  readonly name: string;
  /** The provider's one-line preview of the call's arguments. */
  readonly summary: string;
  /** The agent's own label for the call, when it wrote one. */
  readonly description?: string | undefined;
  readonly output?: string | undefined;
  readonly failed?: boolean | undefined;
  readonly running?: boolean | undefined;
  /** It, or a call made along with it, went on in the background. */
  readonly wentToBackground?: boolean | undefined;
}

export function activityStepFromTranscriptTool(
  call: TranscriptToolCall,
  options: StepWordingOptions = {},
): ActivityStep {
  const name = call.name.trim();
  const lower = name.toLowerCase();
  // Providers fall back to `<tool>: <args>` for tools they have no preview for.
  const rawSummary = call.summary.trim();
  const summary = rawSummary.toLowerCase().startsWith(`${lower}:`)
    ? rawSummary.slice(name.length + 1).trim()
    : rawSummary;
  const failed = call.failed === true;
  const timing = { running: call.running === true, durationMs: null };

  if (
    /^(?:bash|powershell|shell|shell_command|exec_command|local_shell|run_command)$/u.test(lower)
  ) {
    return finishStep(
      call.id,
      commandStepDraft({
        command: summary || name,
        description: call.description?.trim() || null,
        failed,
        output: call.output,
        exitCode: undefined,
        running: timing.running,
        unfinished: call.wentToBackground ? "running" : undefined,
      }),
      timing,
    );
  }
  const draft = transcriptToolDraft(name, summary, failed, options);
  const withCall: StepDraft =
    draft.detail && Object.keys(draft.detail).length > 0
      ? draft
      : { ...draft, detail: summary ? { call: `${name}: ${summary}` } : {} };
  return finishStep(call.id, withOutcome(withCall, { failed, output: call.output }), timing);
}

/** A transcript tool call other than a shell command, before its result. */
function transcriptToolDraft(
  name: string,
  summary: string,
  failed: boolean,
  options: StepWordingOptions,
): StepDraft {
  const lower = name.toLowerCase();
  if (/^(?:read|read_file|view)$/u.test(lower)) {
    return readDraft(summary || undefined, options);
  }
  if (/^(?:grep|glob|search|codebase_search|rg|find)$/u.test(lower)) {
    return searchDraft(summary || undefined);
  }
  if (/^(?:ls|list_dir|list_files)$/u.test(lower)) {
    const folder = summary ? pathBasename(summary) : null;
    return {
      routine: true,
      tallies: [{ tally: "list" }],
      icon: "list",
      label: folder ? `Listed ${folder}` : "Listed files",
      liveLabel: folder ? `Listing ${folder}` : "Listing files",
    };
  }
  if (
    /^(?:edit|write|multiedit|notebookedit|apply_patch|str_replace_editor|create_file)$/u.test(
      lower,
    )
  ) {
    const file = summary && looksLikePath(summary) ? pathBasename(summary) : null;
    const wrote = lower === "write" || lower === "create_file";
    const subject = file ?? "files";
    return {
      // An edit that did not apply is the agent's to retry: it stays folded.
      routine: failed,
      icon: "edit",
      label: `${wrote ? "Wrote" : "Edited"} ${subject}`,
      liveLabel: `${wrote ? "Writing" : "Editing"} ${subject}`,
    };
  }
  if (/^(?:webfetch|web_fetch)$/u.test(lower)) {
    const where = summary ? urlLabel(summary) : null;
    return {
      routine: true,
      tallies: [{ tally: "fetch" }],
      icon: "web",
      label: where ? `Read ${where}` : "Read a web page",
      liveLabel: where ? `Reading ${where}` : "Reading a web page",
    };
  }
  if (/^(?:websearch|web_search)$/u.test(lower)) {
    const query = summary ? truncate(summary, 60) : null;
    return {
      routine: true,
      tallies: [{ tally: "web" }],
      icon: "web",
      label: query ? `Searched the web for ${query}` : "Searched the web",
      liveLabel: query ? `Searching the web for ${query}` : "Searching the web",
    };
  }
  if (/^(?:todowrite|taskcreate|taskupdate|update_plan)$/u.test(lower)) {
    return {
      routine: true,
      tallies: [{ tally: "plan" }],
      icon: "tool",
      label: "Updated the plan",
      liveLabel: "Updating the plan",
    };
  }
  if (lower === "toolsearch") {
    return { routine: true, icon: "tool", label: "Loaded tools", liveLabel: "Loading tools" };
  }
  if (lower === "task" || lower === "agent" || lower === "spawn_agent") {
    return {
      routine: false,
      icon: "agent",
      label: summary ? `Started an agent: ${truncate(summary, 80)}` : "Started an agent",
      liveLabel: "Starting an agent",
    };
  }
  const mcp = parseMcpCall(name);
  if (mcp) {
    return mcpDraft(
      unwrapCompactMcpCall({ ...mcp, args: summary && summary !== name ? summary : mcp.args }),
      options,
    );
  }
  return genericToolDraft(name, undefined, options);
}

/** Output whose call the reader cannot see (it is on an earlier transcript
 *  page), kept one click away instead of dropped. */
export function activityStepForOrphanOutput(id: string, output: string): ActivityStep {
  return finishStep(
    id,
    {
      routine: true,
      icon: "tool",
      label: "Output from an earlier step",
      detail: { output },
    },
    { running: false, durationMs: null },
  );
}

// ---------------------------------------------------------------------------
// Groups: the summary sentence and the live label
// ---------------------------------------------------------------------------

const TALLY_ORDER: ReadonlyArray<ActivityTally> = [
  "read",
  "search",
  "list",
  "git",
  "github",
  "web",
  "fetch",
  "browser",
  "plan",
  "background",
  "tool",
];

function tallyPhrase(tally: ActivityTally, marks: ReadonlyArray<ActivityTallyMark>): string {
  const count = marks.length;
  switch (tally) {
    case "read": {
      const named = new Set(
        marks.map((mark) => mark.subject?.toLowerCase()).filter((subject) => subject),
      );
      const unnamed = marks.filter((mark) => !mark.subject).length;
      const files = named.size + unnamed;
      const onlySubject = marks.find((mark) => mark.subject)?.subject;
      return files === 1 && onlySubject
        ? `read ${onlySubject}`
        : `read ${countWord(files, "file")}`;
    }
    case "search":
      return count === 1
        ? "searched once"
        : count === 2
          ? "searched twice"
          : `searched ${count} times`;
    case "list":
      return count === 1 ? "listed a folder" : `listed ${countWord(count, "folder")}`;
    case "git":
      return "checked git";
    case "github":
      return "checked GitHub";
    case "web":
      return count === 1
        ? "searched the web"
        : count === 2
          ? "searched the web twice"
          : `searched the web ${count} times`;
    case "fetch":
      return count === 1 ? "read a web page" : `read ${countWord(count, "web page")}`;
    case "browser":
      return count === 1 ? "used the browser" : `used the browser ${count} times`;
    case "plan":
      return "updated the plan";
    case "background":
      return count === 1 ? "finished a background task" : `finished ${count} background tasks`;
    case "tool":
      return count === 1 ? "used a tool" : `used ${countWord(count, "tool")}`;
  }
}

/** The one sentence a run of routine steps folds into:
 *  "Read 5 files, searched 4 times, and checked GitHub". */
export function summarizeRoutineSteps(steps: ReadonlyArray<ActivityStep>): string {
  if (steps.length === 1) {
    return steps[0]!.label;
  }
  const marksByTally = new Map<ActivityTally, ActivityTallyMark[]>();
  for (const step of steps) {
    for (const mark of step.tallies) {
      const marks = marksByTally.get(mark.tally) ?? [];
      marks.push(mark);
      marksByTally.set(mark.tally, marks);
    }
  }
  const parts = TALLY_ORDER.flatMap((tally) => {
    const marks = marksByTally.get(tally);
    return marks && marks.length > 0 ? [tallyPhrase(tally, marks)] : [];
  });
  if (parts.length === 0) {
    return steps.every((step) => step.icon === "thinking")
      ? "Thought it through"
      : countWord(steps.length, "step");
  }
  return capitalize(joinWords(parts));
}

/** Settled order for a group: the routine steps that fold into the summary
 *  sentence, and the ones worth a line of their own. Running steps belong to
 *  the live line, not the group. */
export function partitionActivitySteps(steps: ReadonlyArray<ActivityStep>): {
  readonly routine: ReadonlyArray<ActivityStep>;
  readonly notable: ReadonlyArray<ActivityStep>;
} {
  const routine: ActivityStep[] = [];
  const notable: ActivityStep[] = [];
  for (const step of steps) {
    if (step.running) continue;
    (step.routine ? routine : notable).push(step);
  }
  return { routine, notable };
}

export type ActivityLineItem =
  | { readonly kind: "step"; readonly step: ActivityStep }
  | {
      readonly kind: "edits";
      readonly id: string;
      readonly label: string;
      readonly steps: ReadonlyArray<ActivityStep>;
      readonly diff: ActivityStep["diff"];
    };

const EDIT_RUN_MIN_LENGTH = 3;

/** "Edited 3 files", counting a file edited twice once, and the edits' diff. */
function summarizeEdits(edits: ReadonlyArray<ActivityStep>): {
  readonly label: string;
  readonly diff: ActivityStep["diff"];
} {
  const files = new Set(
    edits.flatMap((step) =>
      step.detail.files && step.detail.files.length > 0
        ? step.detail.files.map((file) => file.path.toLowerCase())
        : [step.id],
    ),
  );
  const withDiff = edits.filter((step) => step.diff !== null);
  return {
    label: `Edited ${countWord(files.size, "file")}`,
    diff:
      withDiff.length > 0
        ? withDiff.reduce(
            (total, step) => ({
              additions: total.additions + step.diff!.additions,
              deletions: total.deletions + step.diff!.deletions,
            }),
            { additions: 0, deletions: 0 },
          )
        : null,
  };
}

/** The lines a group's notable steps take. Three or more edits in a row read
 *  as one "Edited 6 files" line that opens into the files. */
export function activityLineItems(notable: ReadonlyArray<ActivityStep>): ActivityLineItem[] {
  const items: ActivityLineItem[] = [];
  let run: ActivityStep[] = [];
  const flush = () => {
    if (run.length >= EDIT_RUN_MIN_LENGTH) {
      items.push({ kind: "edits", id: `edits:${run[0]!.id}`, ...summarizeEdits(run), steps: run });
    } else {
      items.push(...run.map((step) => ({ kind: "step" as const, step })));
    }
    run = [];
  };
  for (const step of notable) {
    if (step.icon === "edit" && step.tone === "neutral") {
      run.push(step);
      continue;
    }
    flush();
    items.push({ kind: "step", step });
  }
  flush();
  return items;
}

/** How many of its newest lines a stretch that has not folded shows; the ones
 *  before them read as one folded line above, so a long run stops growing. */
export const OPEN_TAIL_LINES = 4;

/**
 * A stretch the agent is still on, drawn as it happens: its newest steps each
 * on a line of their own, looking around included, in the order they landed,
 * and everything before them left to fold into one line above. A line only
 * ever arrives at the bottom and leaves at the top, so edits are not gathered
 * into runs here. Steps the summary sentence never counts (a finished thought,
 * a tool load) take no line: they wait in the fold, where the opened summary
 * lists them.
 */
export function liveStretchLines(steps: ReadonlyArray<ActivityStep>): {
  readonly earlier: ReadonlyArray<ActivityStep>;
  readonly tail: ReadonlyArray<ActivityStep>;
} {
  const settled = steps.filter((step) => !step.running);
  const tail = settled
    .filter((step) => !step.routine || step.tallies.length > 0)
    .slice(-OPEN_TAIL_LINES);
  const shown = new Set(tail);
  return { earlier: settled.filter((step) => !shown.has(step)), tail };
}

/** One piece of a folded stretch's line. */
export interface StretchPart {
  /** Which part of the stretch this is, steady from one render to the next. */
  readonly id: string;
  readonly text: string;
  readonly tone: ActivityTone;
  readonly diff: ActivityStep["diff"];
}

/** How the folded line counts the other steps worth a line, by kind. */
const OTHER_STEP_WORDS: Partial<Record<ActivityIcon, (count: number) => string>> = {
  command: (count) => (count === 1 ? "ran a command" : `ran ${count} commands`),
  agent: (count) => (count === 1 ? "started an agent" : `started ${count} agents`),
  question: (count) => (count === 1 ? "asked you a question" : `asked you ${count} questions`),
  image: (count) => (count === 1 ? "viewed an image" : `viewed ${count} images`),
};

/**
 * A finished stretch of work as one line, in the order a reader asks about it:
 * what went wrong, then what the agent looked at, what it changed, what else it
 * did, and which checks passed ("1 of 12 tests failed · read 3 files · edited 2
 * files +43 / -11"). A narrow screen cuts the end off, so the failures (red)
 * and blocks (amber) lead. A rerun check counts once, by its last result.
 */
export function summarizeStretch(
  steps: ReadonlyArray<ActivityStep>,
  expanded = false,
): StretchPart[] {
  const { routine, notable } = partitionActivitySteps(steps);
  const parts: Array<{
    id: string;
    text: string;
    tone: ActivityTone;
    diff?: ActivityStep["diff"];
  }> = [];

  const counted = routine.filter((step) => step.tallies.length > 0);
  if (counted.length > 0) {
    parts.push({ id: "looked", text: summarizeRoutineSteps(counted), tone: "neutral" });
  }
  const edits = notable.filter((step) => step.icon === "edit" && step.tone === "neutral");
  if (edits.length > 0) {
    const { label, diff } = summarizeEdits(edits);
    parts.push({ id: "edits", text: label, tone: "neutral", diff });
  }
  const others = notable.filter(
    (step) =>
      step.checkKey === null &&
      step.icon !== "edit" &&
      step.tone !== "fail" &&
      step.tone !== "warning",
  );
  if (others.length === 1) {
    parts.push({ id: "other", text: others[0]!.label, tone: "neutral" });
  } else if (others.length > 1) {
    const countByIcon = new Map<ActivityIcon, number>();
    for (const step of others) {
      const icon = OTHER_STEP_WORDS[step.icon] ? step.icon : "tool";
      countByIcon.set(icon, (countByIcon.get(icon) ?? 0) + 1);
    }
    for (const [icon, count] of countByIcon) {
      const words = OTHER_STEP_WORDS[icon];
      parts.push({
        id: `other:${icon}`,
        text: words ? words(count) : countWord(count, "more step"),
        tone: "neutral",
      });
    }
  }
  const checkRuns = notable.flatMap((step) =>
    step.checkResult ? [{ step, result: step.checkResult }] : [],
  );
  const checks = standingCheckResults(checkRuns).map(({ step }) => step);
  // The command hid how these ended ("npm test | tail").
  const unconfirmed = checks.filter((step) => step.tone === "neutral");
  if (unconfirmed.length > 0) {
    const [label, ...others] = new Set(unconfirmed.map((step) => step.label));
    const kinds = [...new Set(unconfirmed.flatMap((step) => checkKindsOfKey(step.checkKey!)))];
    parts.push({
      id: "ran",
      text: others.length === 0 ? label! : `ran ${checksAsRun(kinds)}`,
      tone: "neutral",
    });
  }
  const passed = checks.filter((step) => step.tone === "pass");
  if (passed.length === 1) {
    parts.push({ id: "passed", text: passed[0]!.label, tone: "neutral" });
  } else if (passed.length > 1) {
    const kinds = [...new Set(passed.flatMap((step) => checkKindsOfKey(step.checkKey!)))];
    parts.push({ id: "passed", text: `${checkWords(kinds)} passed`, tone: "neutral" });
  }
  for (const step of checks) {
    if (step.tone === "fail")
      parts.push({ id: `check:${step.checkKey}`, text: step.label, tone: "fail" });
  }
  // "Started tests", once however many of them there are.
  for (const text of new Set(unfinishedCheckRuns(checkRuns).map(({ step }) => step.label))) {
    parts.push({ id: `unfinished:${text}`, text, tone: "neutral" });
  }
  // Keep every attempt in the expanded list. Only an identical, completed
  // command in this stretch can replace a failed attempt in the summary.
  const reruns = new Map<string, ActivityStep>();
  let recovered = 0;
  for (const step of notable) {
    if (!step.retryKey) continue;
    if (step.tone !== "fail" && reruns.get(step.retryKey)?.tone === "fail") recovered++;
    reruns.set(step.retryKey, step);
  }
  if (recovered > 0) {
    parts.push({
      id: "retries",
      text: recovered === 1 ? "1 retry succeeded" : `${recovered} retries succeeded`,
      tone: "neutral",
    });
  }
  const failures = notable.filter(
    (step) =>
      step.tone === "fail" &&
      step.checkKey === null &&
      (!step.retryKey || reruns.get(step.retryKey) === step),
  );
  if (failures.length > 0) {
    parts.push({
      id: "failures",
      // The expanded list already names the action and shows its error.
      text:
        failures.length === 1
          ? expanded
            ? "1 step failed"
            : failures[0]!.label
          : `${failures.length} steps failed`,
      tone: "fail",
    });
  }
  const warnings = notable.filter((step) => step.tone === "warning");
  if (warnings.length > 0) {
    parts.push({
      id: "warnings",
      text: warnings.length === 1 ? warnings[0]!.label : countWord(warnings.length, "warning"),
      tone: "warning",
    });
  }

  if (parts.length === 0) {
    parts.push({ id: "steps", text: countWord(steps.length, "step"), tone: "neutral" });
  }
  const ordered = [
    ...parts.filter((part) => part.tone === "fail"),
    ...parts.filter((part) => part.tone === "warning"),
    ...parts.filter((part) => part.tone !== "fail" && part.tone !== "warning"),
  ];
  return ordered.map((part, index) => ({
    id: part.id,
    text:
      index === 0
        ? capitalize(part.text)
        : /^[A-Z][a-z]/u.test(part.text)
          ? lowerFirst(part.text)
          : part.text,
    tone: part.tone,
    diff: part.diff ?? null,
  }));
}

/** What the live line says while steps run: the newest one, and how many run
 *  beside it. */
export function liveActivityLabel(steps: ReadonlyArray<ActivityStep>): string | null {
  const running = steps.filter((step) => step.running);
  const latest = running.at(-1);
  if (!latest) {
    return null;
  }
  if (running.length === 1) {
    return latest.liveLabel;
  }
  if (running.every((step) => step.tallies[0]?.tally === "read")) {
    return `Reading ${countWord(running.length, "file")}`;
  }
  return `${latest.liveLabel} and ${running.length - 1} more`;
}

/** What the agent is on right now, for the line under a plan's current step. */
export interface CurrentWorkLine {
  readonly label: string;
  readonly icon: ActivityIcon;
  readonly tone: ActivityTone;
  readonly running: boolean;
}

/** How far back from the newest work entry the current-work line looks. */
const CURRENT_WORK_LOOKBACK = 40;

/**
 * The step the main agent is on: whatever runs at the newest end of the work
 * log, in the live line's words ("Reading service.ts"), else the newest step
 * it finished ("Read service.ts"). Entries older than `sinceMs` belong to
 * earlier work and are left out, as is a spawned agent's own activity, which
 * the Agents tab owns. A finished thought is skipped: its words are the
 * thought itself, not a step. Looks back a bounded distance so a long thread
 * costs the same as a short one.
 */
export function currentWorkLine(
  entries: ReadonlyArray<WorkLogEntry>,
  options: ActivityStepOptions & { readonly sinceMs?: number | null } = {},
): CurrentWorkLine | null {
  const running: ActivityStep[] = [];
  let newestSettled: ActivityStep | null = null;
  const stop = Math.max(0, entries.length - CURRENT_WORK_LOOKBACK);
  for (let index = entries.length - 1; index >= stop; index -= 1) {
    const entry = entries[index]!;
    if (options.sinceMs != null && Date.parse(entry.createdAt) < options.sinceMs) {
      break;
    }
    if (entry.sourceAgentThreadId !== undefined) {
      continue;
    }
    const step = activityStepFromWorkLogEntry(entry, {
      workspaceRoot: options.workspaceRoot,
      roomAgentNames: options.roomAgentNames,
    });
    if (!step) {
      continue;
    }
    if (step.running) {
      running.unshift(step);
    } else if (newestSettled === null && step.icon !== "thinking") {
      newestSettled = step;
    }
  }
  const latestRunning = running.at(-1);
  if (latestRunning) {
    return {
      label: liveActivityLabel(running) ?? latestRunning.liveLabel,
      icon: latestRunning.icon,
      tone: latestRunning.tone,
      running: true,
    };
  }
  return newestSettled
    ? {
        label: newestSettled.label,
        icon: newestSettled.icon,
        tone: newestSettled.tone,
        running: false,
      }
    : null;
}

/** A thought's words without the markdown marks a single line would show as typed. */
function withoutEmphasis(thought: string): string {
  return thought.replace(/\*\*|__|`/gu, "");
}

/**
 * The newest words of a thought still running, for the line under the working
 * row: its last paragraph, without markdown emphasis. Null for anything else,
 * including a thought whose words the provider keeps private.
 */
export function liveThoughtText(entry: WorkLogEntry): string | null {
  if (
    entry.tone !== "thinking" ||
    entry.executionState !== "running" ||
    entry.redactedThinking !== false
  ) {
    return null;
  }
  const paragraphs = (entry.detail ?? entry.label)
    .split(/\n\s*\n/u)
    .map((paragraph) =>
      withoutEmphasis(paragraph)
        .replace(/\s+/gu, " ")
        // The row keeps the newest text and marks a cut start with an ellipsis.
        .replace(/^(?:\.\.\.|…)/u, "")
        .trim(),
    )
    .filter((paragraph) => paragraph.length > 0);
  return paragraphs.at(-1) ?? null;
}

/** Shorter than this, a sentence has barely started; the line keeps the one
 *  before it so it never drops to a word or two. */
const MIN_LIVE_SENTENCE_CHARS = 24;

/**
 * The newest sentence of a live thought, for the single line under the
 * working row's "Thinking". A thought paragraph can run several lines; one
 * sentence keeps the row one line tall while the thought streams.
 */
export function newestThoughtSentence(thought: string): string {
  const sentences = thought
    .split(/(?<=[.!?…])\s+(?=["'([]?[A-Z0-9])/u)
    .filter((sentence) => sentence.length > 0);
  const newest = sentences.at(-1) ?? thought;
  const previous = sentences.at(-2);
  return previous && newest.length < MIN_LIVE_SENTENCE_CHARS ? `${previous} ${newest}` : newest;
}

/**
 * A running agent's step as its provider reported it (Claude's task progress:
 * "Editing src\\game\\paint\\workVan.ts", "Running Recheck the timings", or
 * the task's own label, "Check the mobile header"), in the same words the
 * conversation uses for a step still running.
 */
export function plainAgentStep(step: string): string {
  const text = step.replace(/\s+/gu, " ").trim();
  const usingTool = /^Using\s+(\S+)$/u.exec(text);
  const toolAction = usingTool ? mcpCallLiveLabel(usingTool[1]!) : null;
  if (toolAction) {
    return toolAction;
  }
  const file = /^(Reading|Editing|Writing|Viewing|Opening)\s+(.+)$/u.exec(text);
  if (file && looksLikePath(file[2]!)) {
    return `${file[1]} ${truncate(pathBasename(file[2]!), 60)}`;
  }
  const search = /^Searching for\s+(.+)$/u.exec(text);
  if (search) {
    return searchPhrase(search[1]!).live;
  }
  const running = /^Running\s+([A-Z].*)$/u.exec(text);
  if (running) {
    return describeAgentLabel(running[1]!).live;
  }
  // A task label is an imperative, which reads in the present while it runs.
  // When its past tense reads the same ("Read the config"), the label may
  // already be past, so it stays as written.
  const wording = describeAgentLabel(text);
  return wording.past === truncate(text, 120) ? wording.past : wording.live;
}

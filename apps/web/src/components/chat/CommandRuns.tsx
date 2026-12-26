/**
 * Suggested commands in the chat: the Run
 * button on a shell code block in an agent's reply, the card an agent shows
 * with `ask_user_to_run`, how each run is going, and the compact row for the
 * message that hands a run's output back to its agent.
 *
 * ChatView provides the actions (CommandRunActionsContext); an assistant
 * message provides the block's scope (CodeBlockRunScopeContext). Without
 * either, code blocks render as before.
 */
import {
  type CommandDialect,
  type CommandRequestId,
  type CommandRunId,
  type CommandRunMode,
  type CommandRunSource,
  type MessageId,
  type OrchestrationCommandRequest,
  type OrchestrationCommandRun,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import {
  commandInOutputMessage,
  commandRunDuration,
  commandRunIdOfOutputMessage,
} from "@threadlines/shared/commandRuns";
import {
  assessShellCommand,
  prepareShellCommand,
  shellCommandsInMarkdown,
  type ShellCommandAssessment,
} from "@threadlines/shared/shellCommandSafety";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  PlayIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { createContext, memo, use, useMemo, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** What the chat can do with a suggested command; provided by ChatView. */
export interface CommandRunActions {
  /** The thread's server runs commands and the thread has a folder to run them in. */
  readonly supported: boolean;
  /** The server follows a command put in the terminal to its end, so a card's output goes back by itself. */
  readonly followsInserts: boolean;
  /** The shell family the server's terminal speaks. */
  readonly dialect: CommandDialect;
  /** The folder runs start in, shortened for display (e.g. `~/badcode`). */
  readonly cwdLabel: string | null;
  readonly runs: ReadonlyArray<OrchestrationCommandRun>;
  /** Settles once the server has answered. */
  readonly startRun: (input: {
    readonly command: string;
    readonly mode: CommandRunMode;
    readonly source: CommandRunSource;
  }) => Promise<void>;
  readonly sendOutput: (runId: CommandRunId) => void;
  readonly setRequestDismissed: (requestId: CommandRequestId, dismissed: boolean) => void;
  readonly showTerminal: (terminalId: string) => void;
  /** "Terminal 2" while the tab is open; null once it is closed. */
  readonly terminalLabel: (terminalId: string) => string | null;
  /** What the chat calls the agent: "Codex", or a room agent's name. */
  readonly agentLabel: (participantId: ThreadParticipantId | null) => string;
}

export const CommandRunActionsContext = createContext<CommandRunActions | null>(null);

/** The agent reply a code block sits in; only settled replies run commands. */
export interface CodeBlockRunScope {
  readonly messageId: MessageId;
  readonly participantId: ThreadParticipantId | null;
  /** The reply as the server has it, which it checks every run against. */
  readonly text: string;
}

export const CodeBlockRunScopeContext = createContext<CodeBlockRunScope | null>(null);

const replyCommandsCache = new WeakMap<
  CodeBlockRunScope,
  { readonly dialect: CommandDialect; readonly commands: ReadonlySet<string> }
>();

/**
 * The commands the server finds in a reply (shellCommandsInMarkdown), read
 * once per reply. A block offers only these, so a block the server reads
 * differently, like an indented code block, gets no button it would refuse.
 */
function replyCommands(scope: CodeBlockRunScope, dialect: CommandDialect): ReadonlySet<string> {
  const cached = replyCommandsCache.get(scope);
  if (cached?.dialect === dialect) return cached.commands;
  const commands = new Set(shellCommandsInMarkdown(scope.text, dialect).map((block) => block.text));
  replyCommandsCache.set(scope, { dialect, commands });
  return commands;
}

function latestRun(
  runs: ReadonlyArray<OrchestrationCommandRun>,
  matches: (run: OrchestrationCommandRun) => boolean,
): OrchestrationCommandRun | null {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (matches(run)) return run;
  }
  return null;
}

function isRunActive(run: OrchestrationCommandRun | null): boolean {
  return (
    run !== null &&
    (run.status === "starting" || run.status === "running" || run.status === "waiting")
  );
}

/**
 * Whether a run is being asked for. Putting a command in the terminal can wait
 * seconds for the terminal's code before the server hears of it, so the tap
 * has to show on its own.
 */
function useStarting(): [boolean, (started: Promise<void>) => void] {
  const [starting, setStarting] = useState(false);
  return [
    starting,
    (started) => {
      setStarting(true);
      void started.finally(() => setStarting(false));
    },
  ];
}

const linkButtonClass =
  "h-auto px-0 py-0 text-[12.5px] font-medium text-foreground hover:bg-transparent hover:text-foreground/80";

function Separator() {
  return <span className="text-border">|</span>;
}

/** How the latest run of a command is going, with what the user can do next. */
const CommandRunStatusLine = memo(function CommandRunStatusLine(props: {
  readonly run: OrchestrationCommandRun;
  readonly actions: CommandRunActions;
}) {
  const { run, actions } = props;
  const terminal = actions.terminalLabel(run.terminalId);
  const agent = actions.agentLabel(run.participantId);
  const duration = commandRunDuration(run);
  const where = terminal ?? "its terminal";

  let dot: "running" | "success" | "failure" | null = null;
  let text: string;
  switch (run.status) {
    case "starting":
      dot = "running";
      text = "Opening a terminal";
      break;
    case "running":
      dot = "running";
      text = `Running in ${where}`;
      break;
    case "waiting":
      text = `In ${where}. Press Enter there to run it.`;
      break;
    case "submitted":
      text = `Ran in ${where}`;
      break;
    case "finished":
      if (run.mode === "insert") {
        // The shell it was typed into never says how it went.
        text = `Ran in ${where}`;
      } else {
        dot = run.exitCode === null || run.exitCode === 0 ? "success" : "failure";
        text =
          run.exitCode === null || run.exitCode === 0
            ? `Finished in ${where}`
            : run.exitCode === 130
              ? `Stopped in ${where}`
              : `Exited with code ${run.exitCode} in ${where}`;
      }
      if (duration !== null) text += ` · ${duration}`;
      break;
    case "cancelled":
      text = `Cleared from ${where} without running`;
      break;
    case "interrupted":
      text = "Stopped before it finished";
      break;
    case "failed":
      dot = "failure";
      text = `Couldn't start: ${run.error ?? "the terminal did not open"}`;
      break;
  }

  const sent = run.outputSentAt !== null;
  const canSend =
    !sent &&
    run.heldReason !== "agent-left" &&
    (run.status === "running" ||
      run.status === "waiting" ||
      run.status === "submitted" ||
      ((run.status === "finished" || run.status === "interrupted") && run.hasOutput));
  const autoSendPending = run.autoSend && !sent && run.status !== "finished";
  // Output on its way by itself. A command still going can send what it has
  // so far (a dev server never finishes); one not entered yet has nothing.
  const sendsItself = autoSendPending && (run.status === "running" || run.status === "waiting");
  const sendable = canSend && !(sendsItself && run.status === "waiting");
  const held =
    run.heldReason === "stopped"
      ? `You pressed Stop, so it wasn't sent to ${agent}.`
      : run.heldReason === "agent-left"
        ? `${agent} left the room, so it wasn't sent.`
        : run.heldReason === "undelivered"
          ? `It didn't reach ${agent}.`
          : null;

  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-muted-foreground"
      data-command-run-status={run.status}
    >
      {dot !== null ? (
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            dot === "running" && "bg-primary-graph",
            dot === "success" && "bg-success",
            dot === "failure" && "bg-destructive",
          )}
        />
      ) : null}
      <span className="min-w-0">{text}</span>
      {sent ? <span>· Sent to {agent}</span> : null}
      {held !== null && !sent ? <span>· {held}</span> : null}
      {sendsItself ? <span>· {agent} gets the output when it finishes</span> : null}
      {sendable ? (
        <>
          <Separator />
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={linkButtonClass}
            onClick={() => actions.sendOutput(run.runId)}
          >
            {run.status === "running" ? "Send output so far" : `Send output to ${agent}`}
          </Button>
        </>
      ) : null}
      {terminal !== null && run.status !== "failed" ? (
        <>
          <Separator />
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={linkButtonClass}
            onClick={() => actions.showTerminal(run.terminalId)}
          >
            Show terminal
          </Button>
        </>
      ) : null}
    </div>
  );
});

/** Whether CautionLine has anything to say for this command. */
function hasCaution(assessment: ShellCommandAssessment): boolean {
  if (assessment.blocked !== null) return true;
  const caution = assessment.cautions[0];
  return (
    assessment.action === "insert" &&
    caution !== undefined &&
    (caution.tone === "warning" || caution.kind === "placeholder")
  );
}

/** Why a command waits for the user's Enter, when that is worth saying. */
function CautionLine(props: { readonly assessment: ShellCommandAssessment }) {
  const { assessment } = props;
  if (assessment.blocked !== null) {
    return (
      <p className="flex items-start gap-1.5 text-[12.5px] text-muted-foreground">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <span>{assessment.blocked.label}</span>
      </p>
    );
  }
  const caution = assessment.cautions[0];
  if (caution === undefined || assessment.action === "run") return null;
  if (caution.tone === "warning") {
    return (
      <p className="flex items-start gap-1.5 text-[12.5px] text-muted-foreground">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <span>
          <span className="font-medium text-foreground">{caution.label}</span> It goes into the
          terminal without pressing Enter, so you get the last look.
        </span>
      </p>
    );
  }
  if (caution.kind === "placeholder") {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        {caution.label.replace(/\.$/, "")}, then press Enter in the terminal.
      </p>
    );
  }
  return null;
}

/** Why the button puts the command in rather than running it. */
function insertReason(assessment: ShellCommandAssessment): string | undefined {
  const caution = assessment.cautions[0];
  if (assessment.action === "run" || caution === undefined) return undefined;
  return caution.kind === "multi-line"
    ? "More than one line, so it waits for you to press Enter."
    : `${caution.label} It waits for you to press Enter.`;
}

/**
 * A command code block in a settled agent reply: what its button would send,
 * and the latest run of it. Null when the block is not a command this chat's
 * terminal can run (not a command, written for the other shell, a session
 * transcript).
 */
function useCodeBlockCommand(code: string, language: string | undefined) {
  const actions = use(CommandRunActionsContext);
  const scope = use(CodeBlockRunScopeContext);
  // A reply still streaming has no scope, so its blocks skip the parse.
  const dialect = actions?.supported ? actions.dialect : null;
  const prepared = useMemo(() => {
    if (dialect === null || scope === null) return null;
    const block = prepareShellCommand(code, language, dialect);
    return block !== null && replyCommands(scope, dialect).has(block.text) ? block : null;
  }, [code, dialect, language, scope]);
  if (actions === null || scope === null || prepared === null) return null;
  const run = latestRun(
    actions.runs,
    (entry) =>
      entry.source.kind === "message" &&
      entry.source.messageId === scope.messageId &&
      entry.command === prepared.text,
  );
  return { actions, scope, prepared, run };
}

/** The Run (or Put in terminal) button beside a code block's copy button. */
export const CodeBlockRunButton = memo(function CodeBlockRunButton(props: {
  readonly code: string;
  readonly language: string | undefined;
}) {
  const command = useCodeBlockCommand(props.code, props.language);
  const [starting, followStart] = useStarting();
  if (command === null || command.prepared.blocked !== null) return null;
  const { actions, scope, prepared, run } = command;
  const mode: CommandRunMode = prepared.action;
  const busy = starting || isRunActive(run);
  const label =
    mode === "run"
      ? run === null
        ? "Run in terminal"
        : "Run again"
      : run === null
        ? "Put in terminal"
        : "Put in again";
  const reason = insertReason(prepared);
  const buttonProps = {
    type: "button" as const,
    variant: "ghost" as const,
    size: "xs" as const,
    disabled: busy,
    className: "chat-markdown-run-button",
    "data-command-run-mode": mode,
    onClick: () =>
      followStart(
        actions.startRun({
          command: prepared.text,
          mode,
          source: { kind: "message", messageId: scope.messageId },
        }),
      ),
  };
  const content = (
    <>
      {mode === "run" ? <PlayIcon aria-hidden /> : <TerminalIcon aria-hidden />}
      {label}
    </>
  );
  if (reason === undefined) return <Button {...buttonProps}>{content}</Button>;
  return (
    <Tooltip>
      <TooltipTrigger render={<Button {...buttonProps} />}>{content}</TooltipTrigger>
      <TooltipPopup>
        <p>{reason}</p>
      </TooltipPopup>
    </Tooltip>
  );
});

/** Under a code block: why it waits for Enter, and how its latest run went. */
export const CodeBlockRunNotes = memo(function CodeBlockRunNotes(props: {
  readonly code: string;
  readonly language: string | undefined;
}) {
  const command = useCodeBlockCommand(props.code, props.language);
  if (command === null) return null;
  const { actions, prepared, run } = command;
  const caution = hasCaution(prepared);
  if (run === null && !caution) return null;
  return (
    <div className="chat-markdown-run-notes mt-1 flex flex-col gap-0.5 px-0.5">
      {caution ? <CautionLine assessment={prepared} /> : null}
      {run !== null ? <CommandRunStatusLine run={run} actions={actions} /> : null}
    </div>
  );
});

/** From a command card's top to the middle of its title line, or of its one
 *  line once skipped: where an agent's line bends into a card that opens an
 *  answer (MessagesTimeline agentLineOffsets). */
export const commandRequestTitleMiddlePx = (
  request: Pick<OrchestrationCommandRequest, "dismissedAt">,
): number => (request.dismissedAt === null ? 22 : 10);

/** The card an agent shows with `ask_user_to_run`. */
export const CommandRequestRow = memo(function CommandRequestRow(props: {
  readonly request: OrchestrationCommandRequest;
}) {
  const { request } = props;
  const actions = use(CommandRunActionsContext);
  const assessment = useMemo(
    () => assessShellCommand(request.command, request.dialect),
    [request.command, request.dialect],
  );
  const [starting, followStart] = useStarting();
  if (actions === null) return null;
  const agent = actions.agentLabel(request.participantId);
  const run = latestRun(
    actions.runs,
    (entry) => entry.source.kind === "request" && entry.source.requestId === request.requestId,
  );
  const runnable =
    actions.supported && request.dialect === actions.dialect && assessment.blocked === null;
  const start = (mode: CommandRunMode) =>
    followStart(
      actions.startRun({
        command: request.command,
        mode,
        source: { kind: "request", requestId: request.requestId },
      }),
    );

  if (request.dismissedAt !== null) {
    return (
      <div
        className="flex min-h-5 min-w-0 items-center gap-2 px-1 text-[12.5px] leading-5 text-muted-foreground"
        data-command-request-id={request.requestId}
        data-command-request-state="skipped"
      >
        <TerminalIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">
          Skipped <code className="font-mono text-[12px]">{request.command.split("\n")[0]}</code>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className={linkButtonClass}
          onClick={() => actions.setRequestDismissed(request.requestId, false)}
        >
          Undo
        </Button>
      </div>
    );
  }

  const oneClick = assessment.action === "run";
  const busy = starting || isRunActive(run);
  const showButtons = runnable && !busy && (run === null || run.status === "failed");
  return (
    <div
      className="surface-group flex flex-col gap-2 px-3.5 py-3"
      data-command-request-id={request.requestId}
    >
      <div className="flex min-w-0 items-center gap-2 text-[13.5px] leading-5 font-medium text-foreground">
        <TerminalIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">{agent} needs you to run a command</span>
      </div>
      <p className="text-[12.5px] text-muted-foreground">{request.reason}</p>
      <pre className="overflow-x-auto rounded-md bg-background/60 px-3 py-2 font-mono text-[12.5px] leading-relaxed text-foreground">
        {request.command}
      </pre>
      {actions.cwdLabel !== null && runnable ? (
        <p className="font-mono text-[11px] text-muted-foreground">in {actions.cwdLabel}</p>
      ) : null}
      <CautionLine assessment={assessment} />
      {!runnable && assessment.blocked === null ? (
        <p className="text-[12.5px] text-muted-foreground">
          {request.dialect === actions.dialect
            ? "Copy it into a terminal to run it."
            : "It's written for another shell than this computer's terminal, so copy it instead."}
        </p>
      ) : null}
      {starting && !isRunActive(run) ? (
        <p
          role="status"
          className="flex min-w-0 items-center gap-2 text-[12.5px] text-muted-foreground"
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary-graph" />
          Opening a terminal
        </p>
      ) : run !== null ? (
        <CommandRunStatusLine run={run} actions={actions} />
      ) : null}
      {showButtons ? (
        <div className="flex flex-wrap items-center gap-2">
          {oneClick ? (
            <Button type="button" variant="outline" size="xs" onClick={() => start("run")}>
              <PlayIcon aria-hidden />
              Run
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="xs" onClick={() => start("insert")}>
            <TerminalIcon aria-hidden />
            Put in terminal
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => actions.setRequestDismissed(request.requestId, true)}
          >
            Skip
          </Button>
          <span className="ml-auto text-[12.5px] text-muted-foreground">
            {oneClick || actions.followsInserts
              ? `${agent} gets the output when it finishes`
              : `You send ${agent} the output when you're done`}
          </span>
        </div>
      ) : runnable && run !== null && !busy ? (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={linkButtonClass}
            onClick={() => start(oneClick ? "run" : "insert")}
          >
            {oneClick ? "Run again" : "Put in again"}
          </Button>
        </div>
      ) : null}
    </div>
  );
});

/** Whether a user message is the output of a run, handed back to its agent. */
export function isCommandOutputMessage(messageId: string): boolean {
  return commandRunIdOfOutputMessage(messageId) !== null;
}

/**
 * The message that handed a run's output to its agent: one line saying what
 * ran and how it went; the full text the agent got opens below it.
 */
export const CommandOutputMessage = memo(function CommandOutputMessage(props: {
  readonly messageId: string;
  readonly text: string;
  readonly renderText: (text: string) => ReactNode;
  readonly footer?: ReactNode;
}) {
  const actions = use(CommandRunActionsContext);
  const [open, setOpen] = useState(false);
  const runId = commandRunIdOfOutputMessage(props.messageId);
  const run =
    runId === null ? null : (actions?.runs.find((entry) => entry.runId === runId) ?? null);
  const command = run?.command ?? commandInOutputMessage(props.text);
  const duration = run !== null ? commandRunDuration(run) : null;
  const summary =
    run === null
      ? null
      : run.status === "finished"
        ? run.exitCode === null || run.exitCode === 0
          ? `Finished${duration ? ` after ${duration}` : ""}`
          : `Exited with code ${run.exitCode}`
        : run.status === "running"
          ? "Output so far"
          : run.mode === "insert" && run.status !== "interrupted"
            ? "Sent the terminal's output"
            : "Stopped before it finished";
  return (
    <div
      className="flex min-w-0 flex-col gap-1"
      data-command-output-message={runId ?? undefined}
      data-open-fold={open ? "header" : undefined}
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-1.5 text-left text-[13.5px] text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? (
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate">
          {command !== null ? (
            <>
              You ran <code className="font-mono text-[12.5px]">{command.split("\n")[0]}</code>
            </>
          ) : (
            "Command output"
          )}
        </span>
        {summary !== null ? (
          <span className="shrink-0 text-[12.5px] text-muted-foreground">· {summary}</span>
        ) : null}
      </button>
      {open ? <div className="min-w-0">{props.renderText(props.text)}</div> : null}
      {props.footer}
    </div>
  );
});

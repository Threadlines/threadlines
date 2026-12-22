/**
 * Set up checks: picks commands the project already has, runs each once, and
 * turns them on as the actions that run after an agent edits files. No agent
 * is involved unless the user asks for one.
 */
import type {
  ProjectCheckSuggestion,
  ProjectChecksInspectResult,
  ProjectChecksTryResult,
  ProjectScript,
  ScopedProjectRef,
} from "@threadlines/contracts";
import { setupProjectScript, verifyProjectScripts } from "@threadlines/shared/projectScripts";
import { LoaderIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { readEnvironmentConnection } from "~/environments/runtime";
import { cn } from "~/lib/utils";
import type { ProjectChecksSetup } from "~/projectScripts";
import { formatDuration } from "~/session-logic";
import { FailedGlyph, PassedGlyph } from "./chat/ReceiptRow";
import { formatElapsedSince } from "./chat/VerificationCheckCard";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { TickingText } from "./ui/TickingText";

const OWN_COMMAND = "own-command";
/** Checks this slow, taken together, hold up every turn that edits files. */
const SLOW_CHECK_MS = 60_000;

/** A command that was tried and didn't pass. */
export interface FailedCheckTrial {
  readonly command: string;
  readonly result: ProjectChecksTryResult;
}

/** What the user knows when they ask an agent for help with the checks. */
export interface ChecksHelpRequest {
  readonly failed: ReadonlyArray<FailedCheckTrial>;
  /** Commands of the project that could be checks. */
  readonly found: ReadonlyArray<string>;
  /** Commands that are checks already. */
  readonly on: ReadonlyArray<string>;
}

/** Commands from a thread to start with. */
export interface ChecksToStartWith {
  readonly checks: ReadonlyArray<ProjectCheckSuggestion>;
  /** Tries them as soon as the window opens. */
  readonly tryNow: boolean;
  /** Where the thread's changes are, when the project folder may not have them. */
  readonly branch: "unmerged" | "merged" | null;
}

export interface ProjectChecksDialogProps {
  readonly projectRef: ScopedProjectRef;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly onSave: (setup: ProjectChecksSetup) => Promise<void>;
  /** Asks an agent to fix the failed commands, or to help pick or write checks. */
  readonly onAskAgent: (request: ChecksHelpRequest) => void;
  readonly startWith?: ChecksToStartWith | undefined;
}

const NO_CHECKS: ReadonlyArray<ProjectCheckSuggestion> = [];

export function ProjectChecksDialog({
  open,
  onOpenChange,
  ...props
}: ProjectChecksDialogProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <ProjectChecksDialogContent
          key={props.projectRef.projectId}
          {...props}
          open={open}
          onClose={() => onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

type Found =
  | { readonly status: "loading" }
  | ({ readonly status: "ready" } & ProjectChecksInspectResult)
  | { readonly status: "error" };

/** The commands left to try. The first is running. */
interface TrialQueue {
  readonly commands: ReadonlyArray<string>;
  readonly startedAt: string;
}

type Trial = "running" | "waiting" | ProjectChecksTryResult;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function failureText({ outcome, durationMs }: ProjectChecksTryResult): string {
  switch (outcome) {
    case "timed_out":
      return `Timed out after ${formatDuration(durationMs)}.`;
    case "could_not_start":
      return "Couldn't find or start this command.";
    case "packages_missing":
      return "Packages aren't installed in the project folder. Install them, then try again.";
    case "failed":
    case "passed":
      return `Failed after ${formatDuration(durationMs)}.`;
  }
}

/** What the tries come to, and what is left to do before the checks are on. */
function trialsSummary(
  pickedCount: number,
  results: ReadonlyArray<ProjectChecksTryResult>,
  branch: ChecksToStartWith["branch"],
): { readonly text: string; readonly tone: string } {
  const failures = results.filter(({ outcome }) => outcome !== "passed");
  const passedCount = results.length - failures.length;
  const leftCount = pickedCount - results.length;
  const left = leftCount > 1 ? "the rest" : pickedCount === 2 ? "the other" : "the last one";
  const [failure] = failures;
  if (failure !== undefined) {
    const said =
      pickedCount === 1
        ? failureText(failure)
        : leftCount > 0
          ? `${failures.length === 1 ? "1 command" : `${failures.length} commands`} didn't pass. Try ${left}.`
          : passedCount > 0
            ? `${failures.length} of ${pickedCount} didn't pass. Untick ${failures.length === 1 ? "it" : "them"} to turn on the rest.`
            : pickedCount === 2
              ? "Neither passed."
              : "None of them passed.";
    const uncommitted = failures.some(
      ({ outcome, uncommittedChanges }) => outcome === "failed" && uncommittedChanges,
    );
    const why = branch
      ? ` If ${failures.length === 1 ? "it needs" : "they need"} this thread's changes, ${branch === "merged" ? "" : "merge the branch and "}run git pull in the project folder.`
      : uncommitted
        ? " Uncommitted changes in the project folder may be why."
        : "";
    return {
      text: `${said}${why}`,
      tone: "text-destructive-foreground",
    };
  }
  if (leftCount > 0) {
    return {
      text: `${passedCount} of ${pickedCount} passed. Try ${left}, then turn them on.`,
      tone: "text-muted-foreground",
    };
  }
  const totalMs = results.reduce((sum, { durationMs }) => sum + durationMs, 0);
  const who =
    pickedCount === 1 ? "Passed" : `${pickedCount === 2 ? "Both" : `All ${pickedCount}`} passed`;
  const slow =
    totalMs <= SLOW_CHECK_MS
      ? ""
      : pickedCount === 1
        ? " It runs after every turn with edits, so a faster command may work better."
        : " They run after every turn with edits, so faster commands may work better.";
  return {
    text: `${who} in ${formatDuration(totalMs)}. Not on yet.${slow}`,
    tone: "text-success-foreground",
  };
}

/** How one command's try went, in place of what kind of check it is. */
function TrialStatus({ trial }: { readonly trial: Trial }) {
  if (trial === "waiting") return "Waiting";
  if (trial === "running") {
    return (
      <>
        <LoaderIcon
          aria-hidden="true"
          className="size-3.5 animate-spin motion-reduce:animate-none"
        />
        <span className="sr-only">Running</span>
      </>
    );
  }
  const { outcome, durationMs } = trial;
  return (
    <>
      {outcome === "passed" ? <PassedGlyph /> : <FailedGlyph />}
      <span className="sr-only">{outcome === "passed" ? "Passed" : "Didn't pass"}</span>
      {outcome === "could_not_start" || outcome === "packages_missing" ? null : (
        <span className="font-mono tabular-nums">{formatDuration(durationMs)}</span>
      )}
    </>
  );
}

function CommandRow({
  checked,
  disabled,
  onCheckedChange,
  trial,
  kind,
  children,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly trial: Trial | undefined;
  readonly kind?: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2.5 py-2 select-none">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      {children}
      <span className="flex h-4 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        {trial === undefined ? kind : <TrialStatus trial={trial} />}
      </span>
    </label>
  );
}

function ProjectChecksDialogContent({
  projectRef,
  scripts,
  onSave,
  onAskAgent,
  startWith,
  open,
  onClose,
}: ProjectChecksDialogProps & { readonly open: boolean; readonly onClose: () => void }) {
  const { environmentId, projectId } = projectRef;
  const installId = useId();
  // The checks the project had when this opened. Turning more on adds to them while it closes.
  const [checks] = useState(() => verifyProjectScripts(scripts).map((script) => script.command));
  const [found, setFound] = useState<Found>({ status: "loading" });
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set([OWN_COMMAND]));
  const given = startWith?.checks ?? NO_CHECKS;
  // One command can be edited before it is tried. Several get a row each.
  const [ownCommand, setOwnCommand] = useState(given.length === 1 ? given[0]!.command : "");
  const [install, setInstall] = useState(false);
  // By command, and kept until that command finishes again: unticking it, or
  // stopping a second try, never loses how the first one went.
  const [results, setResults] = useState<ReadonlyMap<string, ProjectChecksTryResult>>(
    () => new Map(),
  );
  const [queue, setQueue] = useState<TrialQueue | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopTrialsRef = useRef<(() => void) | null>(null);

  // Closing the dialog stops the commands at once, not when it has faded out.
  useEffect(() => (open ? () => stopTrialsRef.current?.() : undefined), [open]);

  const suggestions = found.status === "ready" ? found.suggestions : [];
  const rows = [
    ...(given.length > 1 && found.status !== "loading"
      ? given.filter(({ command }) => !suggestions.some((entry) => entry.command === command))
      : []),
    ...suggestions,
  ];
  const offeredInstall =
    found.status === "ready" && setupProjectScript(scripts) === null ? found.installCommand : null;
  const typed = ownCommand.trim();
  const picked: ReadonlyArray<ProjectCheckSuggestion> = [
    ...rows.filter(({ command }) => ticked.has(command)),
    ...(typed !== "" &&
    (rows.length === 0 || ticked.has(OWN_COMMAND)) &&
    !rows.some(({ command }) => command === typed && ticked.has(command))
      ? [
          given.find(({ command }) => command === typed) ?? {
            name: "Check",
            command: typed,
            icon: "test" as const,
          },
        ]
      : []),
  ];
  const trialOf = (command: string): Trial | undefined => {
    const place = queue?.commands.indexOf(command) ?? -1;
    return place === 0 ? "running" : place > 0 ? "waiting" : results.get(command);
  };
  const tried = picked.flatMap(({ command }) => {
    const result = results.get(command);
    return result === undefined ? [] : [{ command, result }];
  });
  const untried = picked.filter(({ command }) => !results.has(command));
  const failed: ReadonlyArray<FailedCheckTrial> = tried.filter(
    ({ result }) => result.outcome !== "passed",
  );
  const summary =
    queue !== null || tried.length === 0
      ? null
      : trialsSummary(
          picked.length,
          tried.map(({ result }) => result),
          startWith?.branch ?? null,
        );

  const tick = (key: string, checked: boolean) => {
    const next = new Set(ticked);
    if (checked) next.add(key);
    else next.delete(key);
    setTicked(next);
    setError(null);
  };

  /** Runs them one after the other, as they will run once they are on. */
  const tryCommands = (commands: ReadonlyArray<string>) => {
    setError(null);
    const connection = readEnvironmentConnection(environmentId);
    if (!connection) {
      setError("The computer isn't connected.");
      return;
    }
    const runNext = (left: ReadonlyArray<string>) => {
      const [command, ...rest] = left;
      if (command === undefined) {
        setQueue(null);
        return;
      }
      let ended = false;
      const end = () => {
        ended = true;
        stopTrialsRef.current = null;
        unsubscribe();
      };
      setQueue({ commands: left, startedAt: new Date().toISOString() });
      const unsubscribe = connection.client.projectChecks.tryCommand(
        { projectId, command },
        (result) => {
          if (ended) return;
          end();
          setResults((current) => new Map(current).set(command, result));
          runNext(rest);
        },
        {
          onComplete: (failure) => {
            if (ended) return;
            end();
            setQueue(null);
            setError(errorMessage(failure, "The command stopped before it finished."));
          },
        },
      );
      stopTrialsRef.current = () => {
        end();
        setQueue(null);
      };
    };
    runNext(commands);
  };
  // Reading the project can outlast the window, and a closed one starts nothing.
  const tryAtOnce = useEffectEvent((commands: ReadonlyArray<string>) => {
    if (open) tryCommands(commands);
  });

  useEffect(() => {
    let current = true;
    const connection = readEnvironmentConnection(environmentId);
    const begin = (suggestions: ReadonlyArray<ProjectCheckSuggestion>) => {
      const first = (given.length > 0 ? given : suggestions.slice(0, 1)).map(
        ({ command }) => command,
      );
      const hasRow = (command: string) =>
        given.length > 1 || suggestions.some((entry) => entry.command === command);
      setTicked(
        new Set(
          first.length === 0
            ? [OWN_COMMAND]
            : first.map((command) => (hasRow(command) ? command : OWN_COMMAND)),
        ),
      );
      if (startWith?.tryNow) tryAtOnce(first);
    };
    (
      connection?.client.projectChecks.inspect({ projectId }) ??
      Promise.reject(new Error("Offline"))
    )
      .then((result) => {
        if (!current) return;
        const suggestions = result.suggestions.filter(({ command }) => !checks.includes(command));
        setFound({ status: "ready", ...result, suggestions });
        begin(suggestions);
      })
      .catch(() => {
        if (!current) return;
        setFound({ status: "error" });
        begin([]);
      });
    return () => {
      current = false;
    };
  }, [checks, environmentId, given, projectId, startWith]);

  const turnOn = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave({
        checks: picked.map((check) => ({
          ...check,
          durationMs: results.get(check.command)?.durationMs ?? 0,
        })),
        installCommand: install ? offeredInstall : null,
      });
      onClose();
    } catch (cause) {
      setError(
        errorMessage(cause, `Couldn't turn on the ${picked.length === 1 ? "check" : "checks"}.`),
      );
      setSaving(false);
    }
  };

  const locked = queue !== null || saving;
  const ownCommandInput = (
    <Input
      aria-label="Command"
      className="font-mono"
      placeholder="npm test"
      disabled={locked}
      value={ownCommand}
      onChange={(event) => {
        setOwnCommand(event.target.value);
        setError(null);
      }}
    />
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>{checks.length > 0 ? "Add checks" : "Set up checks"}</DialogTitle>
        <DialogDescription>
          Pick commands to run after an agent edits files. If one fails, the agent tries to fix it.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        {found.status === "loading" ? (
          <p className="text-sm text-muted-foreground">Looking for commands...</p>
        ) : rows.length === 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {found.status === "error"
                ? "Couldn't read this project's files. You can still type a command."
                : checks.length > 0
                  ? "No other check commands found. Type one below."
                  : "No check commands found. Type one below."}
            </p>
            {ownCommandInput}
          </div>
        ) : (
          <div role="group" aria-label="Commands" className="space-y-2">
            <div>
              {rows.map((entry) => (
                <CommandRow
                  key={entry.command}
                  checked={ticked.has(entry.command)}
                  disabled={locked}
                  onCheckedChange={(checked) => tick(entry.command, checked)}
                  trial={trialOf(entry.command)}
                  kind={entry.name}
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                    {entry.command}
                  </span>
                </CommandRow>
              ))}
              <CommandRow
                checked={ticked.has(OWN_COMMAND)}
                disabled={locked}
                onCheckedChange={(checked) => tick(OWN_COMMAND, checked)}
                trial={ticked.has(OWN_COMMAND) ? trialOf(typed) : undefined}
              >
                <span className="min-w-0 flex-1 text-sm">Another command</span>
              </CommandRow>
            </div>
            {ticked.has(OWN_COMMAND) ? ownCommandInput : null}
          </div>
        )}

        {offeredInstall !== null ? (
          <label htmlFor={installId} className="flex cursor-pointer items-center gap-2.5 text-sm">
            <Checkbox
              id={installId}
              checked={install}
              onCheckedChange={(checked) => setInstall(checked === true)}
            />
            <span className="min-w-0">
              Also run <span className="font-mono text-[13px]">{offeredInstall}</span> in each new
              worktree
            </span>
          </label>
        ) : null}

        <div aria-live="polite" className="space-y-2 empty:hidden">
          {queue !== null ? (
            <p className="text-sm text-muted-foreground">
              Running in the project folder...{" "}
              <TickingText
                active
                compute={() => formatElapsedSince(queue.startedAt, Date.now())}
                className="font-mono text-xs tabular-nums"
              />
            </p>
          ) : null}
          {summary !== null ? <p className={cn("text-sm", summary.tone)}>{summary.text}</p> : null}
          {queue === null
            ? failed.map(({ command, result }) => (
                <div key={command} className="space-y-1.5">
                  {picked.length > 1 ? (
                    <p className="text-xs break-words text-muted-foreground">
                      <span className="font-mono text-foreground">{command}</span>:{" "}
                      {failureText(result)}
                    </p>
                  ) : null}
                  {result.outputTail ? (
                    <pre className="max-h-48 overflow-auto rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
                      {result.outputTail}
                    </pre>
                  ) : null}
                </div>
              ))
            : null}
          {error !== null ? <p className="text-sm text-destructive-foreground">{error}</p> : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          className="sm:mr-auto"
          disabled={found.status === "loading"}
          onClick={() => {
            onClose();
            onAskAgent({ failed, found: suggestions.map(({ command }) => command), on: checks });
          }}
        >
          {failed.length === 0
            ? "Ask an agent instead"
            : `Ask an agent to fix ${failed.length === 1 ? "it" : "them"}`}
        </Button>
        {queue !== null ? (
          <Button type="button" variant="outline" onClick={() => stopTrialsRef.current?.()}>
            Stop
          </Button>
        ) : untried.length > 0 || picked.length === 0 ? (
          <Button
            type="button"
            disabled={picked.length === 0 || found.status === "loading"}
            onClick={() => tryCommands(untried.map(({ command }) => command))}
          >
            {tried.length > 0
              ? `Try ${untried.length} more`
              : untried.length > 1
                ? `Try ${untried.length} commands`
                : "Try it"}
          </Button>
        ) : failed.length === 0 ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => tryCommands(picked.map(({ command }) => command))}
            >
              Try again
            </Button>
            <Button type="button" disabled={saving} onClick={() => void turnOn()}>
              {picked.length > 1 ? `Turn on ${picked.length} checks` : "Turn on"}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="outline" disabled={saving} onClick={() => void turnOn()}>
              Turn on anyway
            </Button>
            <Button
              type="button"
              disabled={saving}
              onClick={() => tryCommands(failed.map(({ command }) => command))}
            >
              Try again
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

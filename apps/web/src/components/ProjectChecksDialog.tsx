/**
 * Set up checks: picks a command the project already has, runs it once, and
 * saves it as the action that runs after an agent edits files. No agent is
 * involved unless the user asks for one.
 */
import type {
  ProjectCheckSuggestion,
  ProjectChecksInspectResult,
  ProjectChecksTryResult,
  ProjectScript,
  ScopedProjectRef,
} from "@threadlines/contracts";
import { setupProjectScript, verifyProjectScripts } from "@threadlines/shared/projectScripts";
import { useEffect, useId, useRef, useState } from "react";

import { readEnvironmentConnection } from "~/environments/runtime";
import { cn } from "~/lib/utils";
import type { ProjectChecksSetup } from "~/projectScripts";
import { formatDuration } from "~/session-logic";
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
import { Radio, RadioGroup } from "./ui/radio-group";
import { TickingText } from "./ui/TickingText";

const OWN_COMMAND = "own-command";
/** A check this slow holds up every turn that edits files. */
const SLOW_CHECK_MS = 60_000;

/** A command that was tried and didn't pass. */
export interface FailedCheckTrial {
  readonly command: string;
  readonly result: ProjectChecksTryResult;
}

export interface ProjectChecksDialogProps {
  readonly projectRef: ScopedProjectRef;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly onSave: (setup: ProjectChecksSetup) => Promise<void>;
  /** Asks an agent to fix a failed command, or to write tests when there is none. */
  readonly onAskAgent: (failed: FailedCheckTrial | null) => void;
  /** A command to start with, filled in and ready to try. */
  readonly startWith?: ProjectCheckSuggestion | undefined;
}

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

type Trial =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly startedAt: string }
  | { readonly status: "done"; readonly result: ProjectChecksTryResult }
  | { readonly status: "error"; readonly message: string };

const IDLE: Trial = { status: "idle" };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function trialSummary({ outcome, durationMs, uncommittedChanges }: ProjectChecksTryResult): string {
  const time = formatDuration(durationMs);
  switch (outcome) {
    case "passed":
      return durationMs > SLOW_CHECK_MS
        ? `Passed in ${time}. It runs after every turn with edits, so a faster command may work better.`
        : `Passed in ${time}.`;
    case "timed_out":
      return `Timed out after ${time}.`;
    case "could_not_start":
      return "Couldn't find or start this command.";
    case "packages_missing":
      return "Packages aren't installed in the project folder. Install them, then try again.";
    case "failed":
      return uncommittedChanges
        ? `Failed after ${time}. The project folder has uncommitted changes, which may be why.`
        : `Failed after ${time}.`;
  }
}

function ProjectChecksDialogContent({
  projectRef,
  scripts,
  onSave,
  onAskAgent,
  startWith,
  onClose,
}: ProjectChecksDialogProps & { readonly onClose: () => void }) {
  const { environmentId, projectId } = projectRef;
  const installId = useId();
  // The checks the project had when this opened. Saving adds one while it closes.
  const [checks] = useState(() => verifyProjectScripts(scripts).map((script) => script.command));
  const [found, setFound] = useState<Found>({ status: "loading" });
  const [choice, setChoice] = useState(OWN_COMMAND);
  const [ownCommand, setOwnCommand] = useState(startWith?.command ?? "");
  const [install, setInstall] = useState(false);
  const [trial, setTrial] = useState<Trial>(IDLE);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const stopTrialRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let current = true;
    const connection = readEnvironmentConnection(environmentId);
    (
      connection?.client.projectChecks.inspect({ projectId }) ??
      Promise.reject(new Error("Offline"))
    )
      .then((result) => {
        if (!current) return;
        const suggestions = result.suggestions.filter(({ command }) => !checks.includes(command));
        setFound({ status: "ready", ...result, suggestions });
        const first = startWith ?? suggestions[0];
        setChoice(
          suggestions.find(({ command }) => command === first?.command)?.command ?? OWN_COMMAND,
        );
      })
      .catch(() => {
        if (current) setFound({ status: "error" });
      });
    return () => {
      current = false;
    };
  }, [checks, environmentId, projectId, startWith]);

  // Closing the dialog stops the command.
  useEffect(() => () => stopTrialRef.current?.(), []);

  const suggestions = found.status === "ready" ? found.suggestions : [];
  const offeredInstall =
    found.status === "ready" && setupProjectScript(scripts) === null ? found.installCommand : null;
  const suggestion = suggestions.find((entry) => entry.command === choice);
  const typed = ownCommand.trim();
  const picked: ProjectCheckSuggestion | null =
    suggestion ??
    (typed === ""
      ? null
      : typed === startWith?.command
        ? startWith
        : { name: "Check", command: typed, icon: "test" });
  const running = trial.status === "running";
  const result = trial.status === "done" ? trial.result : null;
  const failed: FailedCheckTrial | null =
    picked !== null && result !== null && result.outcome !== "passed"
      ? { command: picked.command, result }
      : null;

  const pick = (value: string) => {
    setChoice(value);
    setTrial(IDLE);
    setSaveError(null);
  };

  const stopTrial = () => {
    stopTrialRef.current?.();
    stopTrialRef.current = null;
    setTrial(IDLE);
  };

  const startTrial = () => {
    if (picked === null) return;
    setSaveError(null);
    const connection = readEnvironmentConnection(environmentId);
    if (!connection) {
      setTrial({ status: "error", message: "The computer isn't connected." });
      return;
    }
    setTrial({ status: "running", startedAt: new Date().toISOString() });
    stopTrialRef.current = connection.client.projectChecks.tryCommand(
      { projectId, command: picked.command },
      (value) => {
        stopTrial();
        setTrial({ status: "done", result: value });
      },
      {
        onComplete: (failure) => {
          stopTrialRef.current = null;
          setTrial((current) =>
            current.status === "running"
              ? {
                  status: "error",
                  message: errorMessage(failure, "The command stopped before it finished."),
                }
              : current,
          );
        },
      },
    );
  };

  const save = async () => {
    if (picked === null || result === null) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        ...picked,
        durationMs: result.durationMs,
        installCommand: install ? offeredInstall : null,
      });
      onClose();
    } catch (error) {
      setSaveError(errorMessage(error, "Couldn't save the check."));
      setSaving(false);
    }
  };

  const ownCommandInput = (
    <Input
      aria-label="Command"
      className="font-mono"
      placeholder="npm test"
      disabled={running}
      value={ownCommand}
      onChange={(event) => {
        setOwnCommand(event.target.value);
        setTrial(IDLE);
      }}
    />
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle>{checks.length > 0 ? "Add a check" : "Set up checks"}</DialogTitle>
        <DialogDescription>
          Pick a command to run after an agent edits files. If it fails, the agent tries to fix it.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        {found.status === "loading" ? (
          <p className="text-sm text-muted-foreground">Looking for commands...</p>
        ) : suggestions.length === 0 ? (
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
          <div className="space-y-2">
            <RadioGroup
              aria-label="Command"
              className="gap-0"
              disabled={running}
              value={choice}
              onValueChange={(value) => pick(value as string)}
            >
              {suggestions.map((entry) => (
                <label
                  key={entry.command}
                  className="flex cursor-pointer items-center gap-2.5 py-2"
                >
                  <Radio value={entry.command} />
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                    {entry.command}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">{entry.name}</span>
                </label>
              ))}
              <label className="flex cursor-pointer items-center gap-2.5 py-2">
                <Radio value={OWN_COMMAND} />
                <span className="text-sm">Another command</span>
              </label>
            </RadioGroup>
            {choice === OWN_COMMAND ? ownCommandInput : null}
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
          {trial.status === "running" ? (
            <p className="text-sm text-muted-foreground">
              Running in the project folder...{" "}
              <TickingText
                active
                compute={() => formatElapsedSince(trial.startedAt, Date.now())}
                className="font-mono text-xs tabular-nums"
              />
            </p>
          ) : null}
          {trial.status === "error" ? (
            <p className="text-sm text-destructive-foreground">{trial.message}</p>
          ) : null}
          {result !== null ? (
            <p
              className={cn(
                "text-sm",
                result.outcome === "passed"
                  ? "text-success-foreground"
                  : "text-destructive-foreground",
              )}
            >
              {trialSummary(result)}
            </p>
          ) : null}
          {result !== null && result.outcome !== "passed" && result.outputTail ? (
            <pre className="max-h-48 overflow-auto rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
              {result.outputTail}
            </pre>
          ) : null}
          {saveError !== null ? (
            <p className="text-sm text-destructive-foreground">{saveError}</p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          className="sm:mr-auto"
          onClick={() => {
            onClose();
            onAskAgent(failed);
          }}
        >
          {failed === null ? "Ask an agent instead" : "Ask an agent to fix it"}
        </Button>
        {running ? (
          <Button type="button" variant="outline" onClick={stopTrial}>
            Stop
          </Button>
        ) : result === null ? (
          <Button type="button" disabled={picked === null} onClick={startTrial}>
            Try it
          </Button>
        ) : result.outcome === "passed" ? (
          <>
            <Button type="button" variant="outline" disabled={saving} onClick={startTrial}>
              Try again
            </Button>
            <Button type="button" disabled={saving} onClick={() => void save()}>
              Save
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="outline" disabled={saving} onClick={() => void save()}>
              Save anyway
            </Button>
            <Button type="button" disabled={saving} onClick={startTrial}>
              Try again
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

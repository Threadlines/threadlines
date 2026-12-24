/**
 * Settings › General › Scripts at launch: the user's own commands that start
 * when the desktop app opens and stop when it quits, each with how it is
 * doing. The desktop app keeps and runs the list; a browser, a phone and a
 * linked computer never show it.
 */
import type { DesktopLaunchScript } from "@threadlines/contracts";
import { type FormEvent, useEffect, useId, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { describeUnknownError } from "../../rpc/transportError";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { failureNotice, toastManager } from "../ui/toast";
import { describeFailureReason } from "../ui/toast.logic";
import { SETTINGS_GROUP_ROW_CLASS, SettingsSection } from "./settingsLayout";

type Scripts = readonly DesktopLaunchScript[];

const ROW_CLASS = cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-2.5");
const LINE_CLASS = "text-[12.5px] leading-[18px]";

const STATE_LABELS = {
  starting: "Starting…",
  running: "Running",
  finished: "Finished",
  failed: "Failed",
} as const satisfies Record<DesktopLaunchScript["state"], string>;

export function LaunchScriptsSection() {
  const bridge = window.desktopBridge;
  // Null until the desktop app has answered.
  const [scripts, setScripts] = useState<Scripts | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The script being edited, "new" while adding one, or null.
  const [editing, setEditing] = useState<DesktopLaunchScript | "new" | null>(null);

  useEffect(() => {
    // Before the first read, so that no change falls between the two.
    const unsubscribe = bridge?.onLaunchScriptsChanged?.(setScripts);
    bridge?.getLaunchScripts?.().then(setScripts, (error: unknown) => {
      setProblem(describeFailureReason(describeUnknownError(error)));
    });
    return unsubscribe;
  }, [bridge]);

  const remove = async (script: DesktopLaunchScript) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      `Remove this script?\nIt stops now and no longer starts with Threadlines.\n\n${script.command}`,
    );
    if (!confirmed) return;
    try {
      await bridge?.removeLaunchScript?.(script.id);
    } catch (error) {
      toastManager.add(failureNotice({ title: "Couldn't remove the script", error }));
    }
  };

  return (
    <>
      <SettingsSection
        place="general.launchScripts"
        description="Your own commands, started in your home folder when Threadlines opens and stopped when it quits. Use a command that stays open: a program it only launches can keep running."
        headerAction={
          <Button size="xs" variant="outline" onClick={() => setEditing("new")}>
            Add a script
          </Button>
        }
      >
        {scripts === null ? (
          problem !== null && (
            <>
              <Line className="text-warning-foreground">{problem}</Line>
              <Line className="text-muted-foreground">
                Once that's fixed, leave this page and come back.
              </Line>
            </>
          )
        ) : scripts.length === 0 ? (
          <Line className="text-muted-foreground">No scripts yet.</Line>
        ) : (
          scripts.map((script, index) => (
            <LaunchScriptRow
              // oxlint-disable-next-line react/no-array-index-key -- a saved edit gets a new id, and its row keeps its buttons
              key={index}
              script={script}
              onEdit={() => setEditing(script)}
              onRemove={() => void remove(script)}
            />
          ))
        )}
      </SettingsSection>
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        {editing !== null ? (
          <LaunchScriptDialog
            script={editing === "new" ? null : editing}
            onClose={() => setEditing(null)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

/** What the section says when it has no scripts to show. */
function Line({ className, children }: { className: string; children: string }) {
  return (
    <div className={ROW_CLASS}>
      <p className={cn(LINE_CLASS, "break-words", className)}>{children}</p>
    </div>
  );
}

/** A command, how it is doing, and what it last said when it failed. */
function LaunchScriptRow({
  script,
  onEdit,
  onRemove,
}: {
  readonly script: DesktopLaunchScript;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const failed = script.state === "failed";
  return (
    <div className={ROW_CLASS} data-testid="launch-script">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1 space-y-0.5">
          <h3
            className="truncate font-mono text-[12.5px] leading-[19px] text-foreground"
            title={script.command}
          >
            {script.command}
          </h3>
          <p
            role="status"
            className={cn(LINE_CLASS, failed ? "text-warning-foreground" : "text-muted-foreground")}
          >
            {STATE_LABELS[script.state]}
            {failed && script.exitCode !== null ? ` with exit code ${script.exitCode}` : null}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            aria-label={`Edit ${script.command}`}
            onClick={onEdit}
          >
            Edit
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            aria-label={`Remove ${script.command}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
      </div>
      {failed && script.output !== "" ? (
        <pre className="mt-1.5 max-h-32 overflow-auto font-mono text-[12px] leading-[17px] break-words whitespace-pre-wrap text-muted-foreground">
          {script.output}
        </pre>
      ) : null}
    </div>
  );
}

/** Add for `script` null, Edit for one. Saving starts the command. */
function LaunchScriptDialog({
  script,
  onClose,
}: {
  readonly script: DesktopLaunchScript | null;
  readonly onClose: () => void;
}) {
  const [command, setCommand] = useState(script?.command ?? "");
  const [saving, setSaving] = useState(false);
  const fieldId = useId();
  const canSave = !saving && command.trim() !== "";

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    try {
      await window.desktopBridge?.saveLaunchScript?.({ id: script?.id ?? null, command });
      onClose();
    } catch (error) {
      toastManager.add(failureNotice({ title: "Couldn't save the script", error }));
      setSaving(false);
    }
  };

  return (
    <DialogPopup>
      <form className="contents" onSubmit={(event) => void save(event)}>
        <DialogHeader>
          <DialogTitle>{script === null ? "Add a script" : "Edit script"}</DialogTitle>
          <DialogDescription className={LINE_CLASS}>
            It starts as soon as you save it, and then each time Threadlines opens.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="grid gap-1.5">
          <label className="text-xs font-medium text-foreground" htmlFor={fieldId}>
            Command
          </label>
          <Input
            id={fieldId}
            className="font-mono"
            value={command}
            maxLength={8_000}
            disabled={saving}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setCommand(event.target.value)}
          />
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!canSave}>
            {script === null ? "Add" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </DialogPopup>
  );
}

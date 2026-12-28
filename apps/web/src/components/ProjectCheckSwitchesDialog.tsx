import type { ProjectScript } from "@threadlines/contracts";
import { verifyProjectScripts } from "@threadlines/shared/projectScripts";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "./ui/button";
import { SETTINGS_GROUP_ROW_CLASS, SettingsGroup } from "./settings/settingsLayout";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Switch } from "./ui/switch";
import { failureNotice, toastManager } from "./ui/toast";

export type SetProjectChecks = (scriptIds: ReadonlySet<string>) => Promise<void>;

/** Picks which of the project's actions run as checks after an agent edits files. */
export function ProjectCheckSwitchesDialog({
  open,
  onOpenChange,
  scripts,
  onSetChecks,
  onAddCheck,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly onSetChecks: SetProjectChecks;
  /** Looks for more commands. Absent where the project's computer can't. */
  readonly onAddCheck?: (() => void) | undefined;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Checks after edits</DialogTitle>
          <DialogDescription>
            Threadlines runs these in order after an agent edits files.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ProjectCheckSwitches scripts={scripts} onSetChecks={onSetChecks} />
        </DialogPanel>
        {onAddCheck ? (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onAddCheck}>
              Add checks
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function ProjectCheckSwitches({
  scripts,
  onSetChecks,
}: {
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly onSetChecks: SetProjectChecks;
}) {
  // What the user picked while the dialog is open. Each save names every check,
  // so a quick second switch can't undo the first.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const on = picked ?? new Set(verifyProjectScripts(scripts).map((script) => script.id));

  const toggle = (scriptId: string, checked: boolean) => {
    const next = new Set(on);
    if (checked) next.add(scriptId);
    else next.delete(scriptId);
    setPicked(next);
    onSetChecks(next).catch((error) => {
      setPicked(null);
      toastManager.add(
        failureNotice({ title: "Couldn't save checks", error, data: { closesWithDialog: true } }),
      );
    });
  };

  return (
    <SettingsGroup>
      {scripts.map((script) => (
        <label
          key={script.id}
          className={cn(
            SETTINGS_GROUP_ROW_CLASS,
            "flex cursor-pointer items-center justify-between gap-4 px-3.5 py-2.5 select-none",
          )}
        >
          <span className="min-w-0">
            <span className="block truncate text-sm text-foreground">{script.name}</span>
            <span className="block truncate font-mono text-xs text-muted-foreground">
              {script.command}
            </span>
          </span>
          <Switch
            aria-label={script.name}
            checked={on.has(script.id)}
            onCheckedChange={(checked) => toggle(script.id, checked)}
          />
        </label>
      ))}
    </SettingsGroup>
  );
}

import {
  DEFAULT_VERIFY_MAX_RETRIES,
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  MAX_VERIFY_MAX_RETRIES,
  MAX_VERIFY_TIMEOUT_SECONDS,
  MIN_VERIFY_TIMEOUT_SECONDS,
  type ProjectScript,
  type ProjectScriptIcon,
  type ResolvedKeybindingsConfig,
} from "@threadlines/contracts";
import {
  verifyMaxRetriesOf,
  verifyProjectScripts,
  verifyTimeoutSecondsOf,
} from "@threadlines/shared/projectScripts";
import {
  BugIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  EthernetPortIcon,
  FlaskConicalIcon,
  HammerIcon,
  ListChecksIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  ReceiptTextIcon,
  SettingsIcon,
  WrenchIcon,
} from "lucide-react";
import React, { type FormEvent, type KeyboardEvent, useCallback, useMemo, useState } from "react";

import {
  keybindingValueForCommand,
  decodeProjectScriptKeybindingRule,
} from "~/lib/projectScriptKeybindings";
import { keybindingFromKeyboardEvent } from "~/components/settings/keybindingCapture";
import {
  commandForProjectScript,
  nextProjectScriptId,
  primaryProjectScript,
} from "~/projectScripts";
import { shortcutLabelForCommand } from "~/keybindings";
import { useCommandHandlers } from "~/commands/commandHandlers";
import { useWindowDragMenu, useWindowDragPress } from "~/hooks/useWindowDragPress";
import {
  LazyProjectChecksDialog,
  LazyProjectCheckSwitchesDialog,
  LazyWorktreePortsDialog,
} from "./chat/chatLazyParts";
import type { ProjectChecksDialogProps } from "./ProjectChecksDialog";
import type { WorktreePortsDialogProps } from "./WorktreePortsDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import type { SetProjectChecks } from "./ProjectCheckSwitchesDialog";
import { Button } from "./ui/button";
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
import { Label } from "./ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "./ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

const SCRIPT_ICONS: Array<{ id: ProjectScriptIcon; label: string }> = [
  { id: "play", label: "Play" },
  { id: "test", label: "Test" },
  { id: "lint", label: "Lint" },
  { id: "configure", label: "Configure" },
  { id: "build", label: "Build" },
  { id: "debug", label: "Debug" },
];

function ScriptIcon({
  icon,
  className = "size-3.5",
}: {
  icon: ProjectScriptIcon;
  className?: string;
}) {
  if (icon === "test") return <FlaskConicalIcon className={className} />;
  if (icon === "lint") return <ListChecksIcon className={className} />;
  if (icon === "configure") return <WrenchIcon className={className} />;
  if (icon === "build") return <HammerIcon className={className} />;
  if (icon === "debug") return <BugIcon className={className} />;
  return <PlayIcon className={className} />;
}

export interface NewProjectScriptInput {
  name: string;
  command: string;
  icon: ProjectScriptIcon;
  runOnWorktreeCreate: boolean;
  runOnWorktreeDelete?: boolean;
  verifyOnTurnEnd?: boolean;
  verifyMaxRetries?: number;
  verifyTimeoutSeconds?: number;
  keybinding: string | null;
}

const VERIFY_RETRY_OPTIONS = Array.from(
  { length: MAX_VERIFY_MAX_RETRIES + 1 },
  (_, index) => index,
);

function formatScriptMenuLabel(script: ProjectScript): string {
  const tags: string[] = [];
  if (script.runOnWorktreeCreate) tags.push("setup");
  if (script.runOnWorktreeDelete) tags.push("cleanup");
  if (script.verifyOnTurnEnd) tags.push("check");
  return tags.length > 0 ? `${script.name} (${tags.join(", ")})` : script.name;
}

interface ProjectScriptsControlProps {
  scripts: ProjectScript[];
  keybindings: ResolvedKeybindingsConfig;
  preferredScriptId?: string | null;
  verificationPaused?: boolean | undefined;
  verificationRunning?: boolean | undefined;
  onRunVerification?: (() => void) | undefined;
  onToggleVerificationPaused?: ((paused: boolean) => void) | undefined;
  onRunScript: (script: ProjectScript) => void;
  onAddScript: (input: NewProjectScriptInput) => Promise<void> | void;
  onUpdateScript: (scriptId: string, input: NewProjectScriptInput) => Promise<void> | void;
  onDeleteScript: (scriptId: string) => Promise<void> | void;
  /** Absent where the project's computer can't look for its commands. */
  checksSetup?: Omit<ProjectChecksDialogProps, "scripts"> | undefined;
  /** Turns on exactly these scripts as checks. Absent where a project can have only one. */
  onSetChecks?: SetProjectChecks | undefined;
  /** Absent where the project has no worktrees or its computer gives them no ports. */
  worktreePorts?: WorktreePortsDialogProps | undefined;
}

export default function ProjectScriptsControl({
  scripts,
  keybindings,
  preferredScriptId = null,
  verificationPaused = false,
  verificationRunning = false,
  onRunVerification,
  onToggleVerificationPaused,
  onRunScript,
  onAddScript,
  onUpdateScript,
  onDeleteScript,
  checksSetup,
  onSetChecks,
  worktreePorts,
}: ProjectScriptsControlProps) {
  const addScriptFormId = React.useId();
  const [editingScriptId, setEditingScriptId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [icon, setIcon] = useState<ProjectScriptIcon>("play");
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [runOnWorktreeCreate, setRunOnWorktreeCreate] = useState(false);
  const [runOnWorktreeDelete, setRunOnWorktreeDelete] = useState(false);
  const [verifyOnTurnEnd, setVerifyOnTurnEnd] = useState(false);
  const [verifyMaxRetries, setVerifyMaxRetries] = useState(DEFAULT_VERIFY_MAX_RETRIES);
  const [verifyTimeoutSeconds, setVerifyTimeoutSeconds] = useState(
    String(DEFAULT_VERIFY_TIMEOUT_SECONDS),
  );
  const [keybinding, setKeybinding] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [checksSetupOpen, setChecksSetupOpen] = useState(false);
  const [checksOpen, setChecksOpen] = useState(false);
  const [portsOpen, setPortsOpen] = useState(false);
  const checkCount = useMemo(() => verifyProjectScripts(scripts).length, [scripts]);
  const openChecksSetup =
    checksSetup && checkCount === 0 ? () => setChecksSetupOpen(true) : undefined;
  const openCheckSwitches =
    !openChecksSetup && onSetChecks && scripts.length > 0 ? () => setChecksOpen(true) : undefined;
  // As the menu's row, for whichever of the two it has.
  useCommandHandlers({
    "project.checks": openChecksSetup
      ? { run: openChecksSetup, opensDialog: true }
      : openCheckSwitches && {
          title: "Checks after edits",
          run: openCheckSwitches,
          opensDialog: true,
        },
  });

  const primaryScript = useMemo(
    () => primaryProjectScript(scripts, preferredScriptId),
    [preferredScriptId, scripts],
  );
  const hasPrimaryScript = primaryScript !== null;
  const runDragPress = useWindowDragPress({ enabled: hasPrimaryScript });
  // Without a script to run, one button holds what's left: adding one, and
  // whatever else the project's computer can set up.
  const hasAddMenu = checksSetup !== undefined || worktreePorts !== undefined || scripts.length > 0;
  const addDragPress = useWindowDragPress({ enabled: !hasPrimaryScript && !hasAddMenu });
  const addDragMenu = useWindowDragMenu({ enabled: !hasPrimaryScript && hasAddMenu });
  const isEditing = editingScriptId !== null;
  const dropdownItemClassName =
    "data-highlighted:bg-transparent data-highlighted:text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground data-highlighted:hover:bg-accent data-highlighted:hover:text-accent-foreground data-highlighted:focus-visible:bg-accent data-highlighted:focus-visible:text-accent-foreground";

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    if (event.key === "Backspace" || event.key === "Delete") {
      setKeybinding("");
      return;
    }
    const next = keybindingFromKeyboardEvent(event, navigator.platform);
    if (!next) return;
    setKeybinding(next);
  };

  const submitAddScript = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedCommand = command.trim();
    if (trimmedName.length === 0) {
      setValidationError("Name is required.");
      return;
    }
    if (trimmedCommand.length === 0) {
      setValidationError("Command is required.");
      return;
    }
    const parsedTimeout = Number(verifyTimeoutSeconds.trim());
    if (
      verifyOnTurnEnd &&
      (!Number.isInteger(parsedTimeout) ||
        parsedTimeout < MIN_VERIFY_TIMEOUT_SECONDS ||
        parsedTimeout > MAX_VERIFY_TIMEOUT_SECONDS)
    ) {
      setValidationError(
        `Timeout must be a whole number between ${MIN_VERIFY_TIMEOUT_SECONDS} and ${MAX_VERIFY_TIMEOUT_SECONDS} seconds.`,
      );
      return;
    }

    setValidationError(null);
    try {
      const scriptIdForValidation =
        editingScriptId ??
        nextProjectScriptId(
          trimmedName,
          scripts.map((script) => script.id),
        );
      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding,
        command: commandForProjectScript(scriptIdForValidation),
      });
      const payload = {
        name: trimmedName,
        command: trimmedCommand,
        icon,
        runOnWorktreeCreate,
        runOnWorktreeDelete,
        verifyOnTurnEnd,
        verifyMaxRetries,
        verifyTimeoutSeconds: verifyOnTurnEnd ? parsedTimeout : DEFAULT_VERIFY_TIMEOUT_SECONDS,
        keybinding: keybindingRule?.key ?? null,
      } satisfies NewProjectScriptInput;
      if (editingScriptId) {
        await onUpdateScript(editingScriptId, payload);
      } else {
        await onAddScript(payload);
      }
      setDialogOpen(false);
      setIconPickerOpen(false);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : "Failed to save action.");
    }
  };

  const openAddDialog = () => {
    setEditingScriptId(null);
    setName("");
    setCommand("");
    setIcon("play");
    setIconPickerOpen(false);
    setRunOnWorktreeCreate(false);
    setRunOnWorktreeDelete(false);
    setVerifyOnTurnEnd(false);
    setVerifyMaxRetries(DEFAULT_VERIFY_MAX_RETRIES);
    setVerifyTimeoutSeconds(String(DEFAULT_VERIFY_TIMEOUT_SECONDS));
    setKeybinding("");
    setValidationError(null);
    setDialogOpen(true);
  };

  const openEditDialog = (script: ProjectScript) => {
    setEditingScriptId(script.id);
    setName(script.name);
    setCommand(script.command);
    setIcon(script.icon);
    setIconPickerOpen(false);
    setRunOnWorktreeCreate(script.runOnWorktreeCreate);
    setRunOnWorktreeDelete(script.runOnWorktreeDelete === true);
    setVerifyOnTurnEnd(script.verifyOnTurnEnd === true);
    setVerifyMaxRetries(verifyMaxRetriesOf(script));
    setVerifyTimeoutSeconds(String(verifyTimeoutSecondsOf(script)));
    setKeybinding(keybindingValueForCommand(keybindings, commandForProjectScript(script.id)) ?? "");
    setValidationError(null);
    setDialogOpen(true);
  };

  const confirmDeleteScript = useCallback(() => {
    if (!editingScriptId) return;
    setDeleteConfirmOpen(false);
    setDialogOpen(false);
    void onDeleteScript(editingScriptId);
  }, [editingScriptId, onDeleteScript]);

  const scriptItems = scripts.map((script) => {
    const shortcutLabel = shortcutLabelForCommand(keybindings, commandForProjectScript(script.id));
    return (
      <MenuItem
        key={script.id}
        className={`group ${dropdownItemClassName}`}
        onClick={() => onRunScript(script)}
      >
        <ScriptIcon icon={script.icon} className="size-4" />
        <span className="truncate">{formatScriptMenuLabel(script)}</span>
        <span className="relative ms-auto flex h-6 min-w-6 items-center justify-end">
          {shortcutLabel && (
            <MenuShortcut className="ms-0 transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0">
              {shortcutLabel}
            </MenuShortcut>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="absolute right-0 top-1/2 size-6 -translate-y-1/2 opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-focus-visible:opacity-100 group-focus-visible:pointer-events-auto"
            aria-label={`Edit ${script.name}`}
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openEditDialog(script);
            }}
          >
            <SettingsIcon className="size-3.5" />
          </Button>
        </span>
      </MenuItem>
    );
  });

  const addMenuItems = (
    <>
      {openChecksSetup ? (
        <MenuItem className={dropdownItemClassName} onClick={openChecksSetup}>
          <CheckCircle2Icon className="size-4" />
          Set up checks
        </MenuItem>
      ) : openCheckSwitches ? (
        <MenuItem className={dropdownItemClassName} onClick={openCheckSwitches}>
          <ReceiptTextIcon className="size-4" />
          Checks after edits
        </MenuItem>
      ) : null}
      {worktreePorts ? (
        <MenuItem className={dropdownItemClassName} onClick={() => setPortsOpen(true)}>
          <EthernetPortIcon className="size-4" />
          Worktree ports
        </MenuItem>
      ) : null}
      <MenuItem className={dropdownItemClassName} onClick={openAddDialog}>
        <PlusIcon className="size-4" />
        Add action
      </MenuItem>
    </>
  );

  return (
    <>
      {primaryScript ? (
        // Boxless like the rest of the header: two plain buttons side by side,
        // each with its own hover, rather than a joined, bordered pair.
        <div role="group" aria-label="Project scripts" className="flex shrink-0 items-center">
          <Button
            {...(runDragPress ?? {})}
            aria-label={`Run ${primaryScript.name}`}
            size="xs"
            variant="ghost"
            className="text-foreground/85 hover:text-foreground"
            onClick={() => onRunScript(primaryScript)}
            tooltip={`Run ${primaryScript.name}`}
          >
            <ScriptIcon icon={primaryScript.icon} />
            <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
              {primaryScript.name}
            </span>
          </Button>
          <Menu highlightItemOnHover={false}>
            <MenuTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost"
                  className="px-0.5 text-muted-foreground hover:text-foreground"
                  aria-label="Script actions"
                />
              }
            >
              <ChevronDownIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              {scriptItems}
              <MenuSeparator />
              {checkCount > 0 && (onRunVerification || onToggleVerificationPaused) ? (
                <>
                  {onRunVerification ? (
                    <MenuItem
                      className={dropdownItemClassName}
                      disabled={verificationRunning}
                      onClick={onRunVerification}
                    >
                      <CheckCircle2Icon className="size-4" />
                      {checkCount === 1 ? "Run check" : `Run ${checkCount} checks`}
                    </MenuItem>
                  ) : null}
                  {onToggleVerificationPaused ? (
                    <MenuItem
                      className={dropdownItemClassName}
                      onClick={() => onToggleVerificationPaused(!verificationPaused)}
                    >
                      {verificationPaused ? (
                        <PlayIcon className="size-4" />
                      ) : (
                        <PauseIcon className="size-4" />
                      )}
                      {verificationPaused
                        ? "Resume checks on this thread"
                        : "Pause checks on this thread"}
                    </MenuItem>
                  ) : null}
                </>
              ) : null}
              {addMenuItems}
            </MenuPopup>
          </Menu>
        </div>
      ) : hasAddMenu ? (
        <Menu
          highlightItemOnHover={false}
          open={addDragMenu.open}
          onOpenChange={addDragMenu.onOpenChange}
        >
          <MenuTrigger
            render={
              <Button
                {...(addDragMenu.triggerProps ?? {})}
                size="xs"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                tooltip={scripts.length > 0 ? "Actions" : "Add action"}
              />
            }
          >
            {scripts.length > 0 ? (
              <WrenchIcon className="size-3.5" />
            ) : (
              <PlusIcon className="size-3.5" />
            )}
            <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
              {scripts.length > 0 ? "Actions" : "Add action"}
            </span>
          </MenuTrigger>
          <MenuPopup align="end">
            {scripts.length > 0 ? (
              <>
                {scriptItems}
                <MenuSeparator />
              </>
            ) : null}
            {addMenuItems}
          </MenuPopup>
        </Menu>
      ) : (
        <Button
          {...(addDragPress ?? {})}
          size="xs"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          onClick={openAddDialog}
          tooltip="Add action"
        >
          <PlusIcon className="size-3.5" />
          <span className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5">
            Add action
          </span>
        </Button>
      )}

      {onSetChecks ? (
        <LazyProjectCheckSwitchesDialog
          open={checksOpen}
          onOpenChange={setChecksOpen}
          scripts={scripts}
          onSetChecks={onSetChecks}
          onAddCheck={
            checksSetup
              ? () => {
                  setChecksOpen(false);
                  setChecksSetupOpen(true);
                }
              : undefined
          }
        />
      ) : null}

      <Dialog
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setIconPickerOpen(false);
          }
        }}
        onOpenChangeComplete={(open) => {
          if (open) return;
          setEditingScriptId(null);
          setName("");
          setCommand("");
          setIcon("play");
          setRunOnWorktreeCreate(false);
          setRunOnWorktreeDelete(false);
          setVerifyOnTurnEnd(false);
          setVerifyMaxRetries(DEFAULT_VERIFY_MAX_RETRIES);
          setVerifyTimeoutSeconds(String(DEFAULT_VERIFY_TIMEOUT_SECONDS));
          setKeybinding("");
          setValidationError(null);
        }}
        open={dialogOpen}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{isEditing ? "Edit Action" : "Add Action"}</DialogTitle>
            <DialogDescription>
              Actions are project-scoped commands you can run from the top bar or keybindings.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form id={addScriptFormId} className="space-y-4" onSubmit={submitAddScript}>
              <div className="space-y-1.5">
                <Label htmlFor="script-name">Name</Label>
                <div className="flex items-center gap-2">
                  <Popover onOpenChange={setIconPickerOpen} open={iconPickerOpen}>
                    <PopoverTrigger
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          className="size-9 shrink-0 hover:bg-popover active:bg-popover data-pressed:bg-popover data-pressed:shadow-xs/5 data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)]"
                          aria-label="Choose icon"
                        />
                      }
                    >
                      <ScriptIcon icon={icon} className="size-4.5" />
                    </PopoverTrigger>
                    <PopoverPopup align="start">
                      <div className="grid grid-cols-3 gap-2">
                        {SCRIPT_ICONS.map((entry) => {
                          const isSelected = entry.id === icon;
                          return (
                            <button
                              key={entry.id}
                              type="button"
                              className={`relative flex flex-col items-center gap-2 rounded-md border px-2 py-2 text-xs ${
                                isSelected
                                  ? "border-primary/70 bg-primary/10"
                                  : "border-border/70 hover:bg-accent/60"
                              }`}
                              onClick={() => {
                                setIcon(entry.id);
                                setIconPickerOpen(false);
                              }}
                            >
                              <ScriptIcon icon={entry.id} className="size-4" />
                              <span>{entry.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </PopoverPopup>
                  </Popover>
                  <Input
                    id="script-name"
                    autoFocus
                    placeholder="Test"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="script-keybinding">Keybinding</Label>
                <Input
                  id="script-keybinding"
                  placeholder="Press shortcut"
                  value={keybinding}
                  readOnly
                  onKeyDown={captureKeybinding}
                />
                <p className="text-xs text-muted-foreground">
                  Press a shortcut. Use <code>Backspace</code> to clear.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="script-command">Command</Label>
                <Textarea
                  id="script-command"
                  placeholder="pnpm run test"
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                />
              </div>
              <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm">
                <div className="space-y-0.5">
                  <div>Run automatically on worktree creation</div>
                  <p className="text-xs text-muted-foreground">
                    Runs in the background. The terminal opens if it fails.
                  </p>
                </div>
                <Switch
                  checked={runOnWorktreeCreate}
                  onCheckedChange={(checked) => setRunOnWorktreeCreate(Boolean(checked))}
                />
              </label>
              {worktreePorts || runOnWorktreeDelete ? (
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm">
                  <div className="space-y-0.5">
                    <div>Run before deleting a worktree</div>
                    <p className="text-xs text-muted-foreground">
                      For cleanup, such as stopping a database. If it fails or takes over 2 minutes,
                      the worktree stays.
                    </p>
                  </div>
                  <Switch
                    checked={runOnWorktreeDelete}
                    onCheckedChange={(checked) => setRunOnWorktreeDelete(Boolean(checked))}
                  />
                </label>
              ) : null}
              <div className="space-y-3 rounded-md border border-border/70 px-3 py-2.5">
                <label className="flex items-center justify-between gap-3 text-sm">
                  <div className="space-y-0.5">
                    <div>Check after edits</div>
                    <p className="text-xs text-muted-foreground">
                      Runs after an agent edits files. If it fails, the agent tries to fix it.
                    </p>
                  </div>
                  <Switch
                    checked={verifyOnTurnEnd}
                    onCheckedChange={(checked) => setVerifyOnTurnEnd(Boolean(checked))}
                  />
                </label>
                {verifyOnTurnEnd ? (
                  <div className="grid grid-cols-1 gap-3 border-t border-border/60 pt-2.5 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label>Auto-fix retries</Label>
                      <div
                        role="group"
                        aria-label="Auto-fix retries"
                        className="flex flex-wrap items-center gap-1"
                      >
                        {VERIFY_RETRY_OPTIONS.map((count) => {
                          const selected = verifyMaxRetries === count;
                          return (
                            <button
                              key={count}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => setVerifyMaxRetries(count)}
                              className={`h-8 min-w-8 rounded-md border px-2 font-mono text-xs tabular-nums transition-colors ${
                                selected
                                  ? "border-primary bg-primary/10 font-medium text-foreground"
                                  : "border-border/70 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                              }`}
                            >
                              {count}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="script-verify-timeout">Timeout (seconds)</Label>
                      <Input
                        id="script-verify-timeout"
                        type="number"
                        min={MIN_VERIFY_TIMEOUT_SECONDS}
                        max={MAX_VERIFY_TIMEOUT_SECONDS}
                        step={10}
                        value={verifyTimeoutSeconds}
                        onChange={(event) => setVerifyTimeoutSeconds(event.target.value)}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
              {validationError && <p className="text-sm text-destructive">{validationError}</p>}
            </form>
          </DialogPanel>
          <DialogFooter>
            {isEditing && (
              <Button
                type="button"
                variant="destructive-outline"
                className="mr-auto"
                onClick={() => setDeleteConfirmOpen(true)}
              >
                Delete
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDialogOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button form={addScriptFormId} type="submit">
              {isEditing ? "Save changes" : "Save action"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {worktreePorts ? (
        <LazyWorktreePortsDialog {...worktreePorts} open={portsOpen} onOpenChange={setPortsOpen} />
      ) : null}

      {checksSetup ? (
        <LazyProjectChecksDialog
          {...checksSetup}
          scripts={scripts}
          open={checksSetupOpen}
          onOpenChange={setChecksSetupOpen}
        />
      ) : null}

      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete action "{name}"?</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button variant="destructive" onClick={confirmDeleteScript}>
              Delete action
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

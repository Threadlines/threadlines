/**
 * Worktree ports: which variables a project's app reads its ports from, so
 * each worktree can run it on ports of its own.
 */
import {
  MAX_WORKTREE_VARIABLE_NAME_LENGTH,
  MAX_WORKTREE_VARIABLE_VALUE_LENGTH,
  MAX_WORKTREE_VARIABLES,
  type ScopedProjectRef,
  type WorktreeVariable,
} from "@threadlines/contracts";
import {
  expandWorktreeVariable,
  isReservedWorktreeVariable,
  WORKTREE_PORT_COUNT,
  worktreePortToken,
} from "@threadlines/shared/worktreeVariables";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { readEnvironmentConnection } from "~/environments/runtime";
import { newCommandId } from "~/lib/utils";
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
import { toastManager } from "./ui/toast";

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PORT_ONLY: WorktreeVariable = { name: "PORT", value: worktreePortToken(0) };

export interface WorktreePortsDialogProps {
  readonly projectRef: ScopedProjectRef;
  readonly variables: ReadonlyArray<WorktreeVariable>;
  /** The folder the chat works in, to show the ports it has. */
  readonly cwd: string | null;
}

export function WorktreePortsDialog({
  open,
  onOpenChange,
  ...props
}: WorktreePortsDialogProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <WorktreePortsDialogContent
          key={props.projectRef.projectId}
          {...props}
          onClose={() => onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

interface Row extends WorktreeVariable {
  readonly key: number;
}

/** Why these can't be saved, or null when they can. */
export function worktreeVariablesProblem(
  variables: ReadonlyArray<WorktreeVariable>,
): string | null {
  const names = new Set<string>();
  for (const { name } of variables) {
    if (name.length === 0) return "Give every variable a name.";
    if (!VARIABLE_NAME.test(name)) {
      return `"${name}" isn't a valid variable name. Use letters, digits and underscores, and don't start with a digit.`;
    }
    if (isReservedWorktreeVariable(name)) return `${name} is reserved. Use another name.`;
    if (names.has(name)) return `${name} is listed twice. Remove or rename one.`;
    names.add(name);
  }
  return null;
}

function WorktreePortsDialogContent({
  projectRef,
  variables,
  cwd,
  onClose,
}: WorktreePortsDialogProps & { readonly onClose: () => void }) {
  const { environmentId, projectId } = projectRef;
  const [rows, setRows] = useState<ReadonlyArray<Row> | null>(() =>
    variables.length > 0 ? variables.map((variable, key) => ({ ...variable, key })) : null,
  );
  const [foundInFiles, setFoundInFiles] = useState(false);
  const [firstPort, setFirstPort] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const connection = readEnvironmentConnection(environmentId);
    (
      connection?.client.worktreePorts.inspect({ projectId, ...(cwd !== null ? { cwd } : {}) }) ??
      Promise.reject(new Error("Offline"))
    )
      .catch(() => ({ suggestions: [], firstPort: null }))
      .then((result) => {
        if (!current) return;
        setFirstPort(result.firstPort);
        const suggested = result.suggestions.length > 0 ? result.suggestions : [PORT_ONLY];
        setRows((present) => present ?? suggested.map((variable, key) => ({ ...variable, key })));
        setFoundInFiles(result.suggestions.length > 0);
      });
    return () => {
      current = false;
    };
  }, [cwd, environmentId, projectId]);

  const edit = (next: (rows: ReadonlyArray<Row>) => ReadonlyArray<Row>) => {
    setRows((present) => next(present ?? []));
    setError(null);
  };
  const filled = (rows ?? [])
    .map(({ name, value }) => ({ name: name.trim(), value: value.trim() }))
    .filter(({ name, value }) => name.length > 0 || value.length > 0);
  const named = (rows ?? []).filter(({ name }) => name.trim().length > 0);

  const save = async () => {
    const problem = worktreeVariablesProblem(filled);
    if (problem !== null) {
      setError(problem);
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      setError("The computer isn't connected.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId,
        worktreeVariables: filled,
      });
      toastManager.add({
        type: "success",
        title: "Worktree ports saved",
        description: "Open a new terminal to use them.",
      });
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Couldn't save the worktree ports. Try again.",
      );
      setSaving(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Worktree ports</DialogTitle>
        <DialogDescription>
          Each worktree gets {WORKTREE_PORT_COUNT} ports of its own, so your app can run in several
          worktrees at once. List the variables it reads its ports from.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        {rows === null ? (
          <p className="text-sm text-muted-foreground">Looking for ports in your .env files...</p>
        ) : (
          <form
            className="space-y-2"
            id={`worktree-ports-${projectId}`}
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {foundInFiles && variables.length === 0 ? (
              <p className="text-xs text-muted-foreground">Suggested from your .env files:</p>
            ) : null}
            {rows.map((row) => (
              <div key={row.key} className="flex items-center gap-2">
                <Input
                  aria-label="Variable"
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="min-w-0 flex-2 font-mono"
                  maxLength={MAX_WORKTREE_VARIABLE_NAME_LENGTH}
                  placeholder="PORT"
                  spellCheck={false}
                  value={row.name}
                  onChange={(event) => {
                    const name = event.target.value;
                    edit((all) => all.map((entry) => (entry === row ? { ...entry, name } : entry)));
                  }}
                />
                <Input
                  aria-label={row.name ? `Value of ${row.name}` : "Value"}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="min-w-0 flex-3 font-mono"
                  maxLength={MAX_WORKTREE_VARIABLE_VALUE_LENGTH}
                  placeholder={worktreePortToken(0)}
                  spellCheck={false}
                  value={row.value}
                  onChange={(event) => {
                    const value = event.target.value;
                    edit((all) =>
                      all.map((entry) => (entry === row ? { ...entry, value } : entry)),
                    );
                  }}
                />
                <Button
                  aria-label={row.name ? `Remove ${row.name}` : "Remove variable"}
                  className="shrink-0 text-muted-foreground"
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                  onClick={() => edit((all) => all.filter((entry) => entry !== row))}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
            {rows.length < MAX_WORKTREE_VARIABLES ? (
              <Button
                className="-ms-2 text-muted-foreground"
                size="xs"
                type="button"
                variant="ghost"
                onClick={() =>
                  edit((all) => [
                    ...all,
                    {
                      name: "",
                      value: worktreePortToken(Math.min(all.length, WORKTREE_PORT_COUNT - 1)),
                      key: Math.max(-1, ...all.map((entry) => entry.key)) + 1,
                    },
                  ])
                }
              >
                <PlusIcon />
                Add variable
              </Button>
            ) : null}
          </form>
        )}
        {firstPort !== null && named.length > 0 ? (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">In this worktree:</p>
            <ul className="font-mono text-xs leading-relaxed break-all">
              {named.map(({ key, name, value }) => (
                <li key={key}>
                  {name.trim()}={expandWorktreeVariable(value.trim(), firstPort)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="space-y-1.5 text-xs text-muted-foreground">
          <p>
            <code>{worktreePortToken(0)}</code> is the worktree's first port,{" "}
            <code>{worktreePortToken(1)}</code> the next, up to{" "}
            <code>{worktreePortToken(WORKTREE_PORT_COUNT - 1)}</code>. The project folder keeps the
            app's usual ports.
          </p>
          <p>
            Vite doesn't read <code>PORT</code> on its own. In its config, set{" "}
            <code>server.port</code> to <code>Number(process.env.PORT) || 5173</code>.
          </p>
        </div>
        {error !== null ? (
          <p aria-live="polite" className="text-sm text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          form={`worktree-ports-${projectId}`}
          disabled={rows === null || saving}
        >
          Save
        </Button>
      </DialogFooter>
    </>
  );
}

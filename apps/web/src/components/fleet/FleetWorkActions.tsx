import { scopeProjectRef } from "@threadlines/client-runtime";
import type { EnvironmentId, ScopedProjectRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";

import { useEnvironmentApiAvailable } from "../../environmentApi";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { sortByName } from "../../lib/nameSort";
import { selectProjectsForEnvironment, useStore } from "../../store";
import { selectTerminalTabs, useTerminalStateStore } from "../../terminalStateStore";
import { openAddProject } from "../addProject/addProjectStore";
import { terminalsPageThreadRef } from "../terminals/terminalsPage.logic";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { failureNotice, toastManager } from "../ui/toast";
import { readReadyFleetConfig, useReadyFleetConfigs } from "./fleetSoftware";

function useWorkProjects(environmentId: EnvironmentId) {
  return useStore(
    useShallow((state) =>
      selectProjectsForEnvironment(state, environmentId).filter(
        (project) => project.kind !== "general-chat",
      ),
    ),
  );
}

/** Whether work can start on the computer now: connected, its settings known. */
function useCanStartWork(environmentId: EnvironmentId): boolean {
  const configFor = useReadyFleetConfigs();
  const connected = useEnvironmentApiAvailable(environmentId);
  return connected && configFor(environmentId) !== null;
}

/**
 * Starts a thread on one computer: a menu of its projects, or Add project
 * when it has none. Shows nothing while the computer can't take one.
 */
export function NewThreadOnComputer({
  environmentId,
  label,
  size = "xs",
  newThreadLabel = "New thread",
  addProjectLabel = "Add project",
  onPick,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly size?: "xs" | "sm";
  readonly newThreadLabel?: string;
  readonly addProjectLabel?: string;
  /** Runs first, for a dialog that closes to show what was picked. */
  readonly onPick?: (picked: "new_thread" | "add_project") => void;
}) {
  const { handleNewThread } = useHandleNewThread();
  const projects = useWorkProjects(environmentId);
  if (!useCanStartWork(environmentId)) return null;
  const start = (ref: ScopedProjectRef) => {
    if (ref.environmentId !== environmentId || !readReadyFleetConfig(environmentId)) {
      toastManager.add({
        type: "warning",
        title: `Reconnect to ${label} to start a thread.`,
      });
      return;
    }
    void handleNewThread(ref, { continueActiveCheckout: false }).catch((error) => {
      toastManager.add(failureNotice({ title: `Couldn't start a thread on ${label}`, error }));
    });
  };
  // A newly created project can reach the store after its draft opens.
  const add = () => {
    onPick?.("add_project");
    openAddProject({ selection: { environmentId, onProjectSelected: start } });
  };
  if (projects.length === 0) {
    return (
      <Button size={size} variant="outline" className="max-w-full" onClick={add}>
        <span className="truncate">{addProjectLabel}</span>
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger render={<Button size={size} variant="outline" className="max-w-full" />}>
        <span className="truncate">{newThreadLabel}</span>
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-[min(22rem,85vw)]">
        {sortByName(projects).map((project) => (
          <MenuItem
            key={project.id}
            onClick={() => {
              onPick?.("new_thread");
              start(scopeProjectRef(environmentId, project.id));
            }}
          >
            <div className="min-w-0">
              <p className="truncate">{project.name}</p>
              <p className="truncate font-mono text-xs text-muted-foreground">{project.cwd}</p>
            </div>
          </MenuItem>
        ))}
        <MenuItem onClick={add}>Add project...</MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function FleetWorkActions({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigate = useNavigate();
  const projects = useWorkProjects(environmentId);
  const hasTabs = useTerminalStateStore(
    (state) =>
      selectTerminalTabs(state.terminalTabsByThreadKey, terminalsPageThreadRef(environmentId))
        .length > 0,
  );
  if (!useCanStartWork(environmentId)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {projects.length > 0 || hasTabs ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({ to: "/terminals", search: { environment: environmentId } })
          }
        >
          Open terminals
        </Button>
      ) : null}
      <NewThreadOnComputer environmentId={environmentId} label={label} />
    </div>
  );
}

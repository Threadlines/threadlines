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

export function FleetWorkActions({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const navigate = useNavigate();
  const { handleNewThread } = useHandleNewThread();
  const projects = useStore(
    useShallow((state) =>
      selectProjectsForEnvironment(state, environmentId).filter(
        (project) => project.kind !== "general-chat",
      ),
    ),
  );
  const hasTabs = useTerminalStateStore(
    (state) =>
      selectTerminalTabs(state.terminalTabsByThreadKey, terminalsPageThreadRef(environmentId))
        .length > 0,
  );
  const configFor = useReadyFleetConfigs();
  const connected = useEnvironmentApiAvailable(environmentId);
  if (!configFor(environmentId) || !connected) return null;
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
  const add = () => openAddProject({ selection: { environmentId, onProjectSelected: start } });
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
      {projects.length ? (
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="outline" />}>New thread</MenuTrigger>
          <MenuPopup align="end" className="max-w-[min(22rem,85vw)]">
            {sortByName(projects).map((project) => (
              <MenuItem
                key={project.id}
                onClick={() => start(scopeProjectRef(environmentId, project.id))}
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
      ) : (
        <Button size="xs" variant="outline" onClick={add}>
          Add project
        </Button>
      )}
    </div>
  );
}

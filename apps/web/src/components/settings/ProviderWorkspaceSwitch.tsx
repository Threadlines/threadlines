/** Saved ChatGPT logins and workspaces in one Codex home. */
import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderWorkspace,
} from "@threadlines/contracts";
import { useState } from "react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ProviderConnectFlow } from "./ProviderConnectFlow";
import { switchableWorkspaces, workspaceDisplayName } from "./providerWorkspaces.logic";

function workspaceKey(workspace: ServerProviderWorkspace) {
  return JSON.stringify([workspace.sessionId, workspace.id]);
}

export function ProviderWorkspaceSwitch(props: {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly provider: ServerProvider;
}) {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const { auth } = props.provider;
  const canAdd = auth.status === "authenticated" && auth.supportsChatgptAccountSwitching === true;
  const workspaces = switchableWorkspaces(auth);
  if (!workspaces && !canAdd) return null;
  const selected =
    workspaces?.find((workspace) => workspaceKey(workspace) === pickedId) ??
    workspaces?.find((workspace) => workspace.current);

  return (
    <div className="grid gap-1.5">
      {workspaces ? (
        <>
          <span className="text-xs font-medium text-foreground">Workspace</span>
          <ProviderConnectFlow
            instanceId={props.instanceId}
            flow="switch-workspace"
            displayName={props.displayName}
            actionLabel="Switch"
            command=""
            surface="browser"
            offerCommandFallback={false}
            buttonVariant="outline"
            workspaceId={selected?.id}
            sessionId={selected?.sessionId}
            actionDisabled={!selected || selected.current}
            onSucceeded={() => setPickedId(null)}
            description={`${props.displayName} chats use this workspace's plan. Switching stops any ${props.displayName} chat that's running.`}
            statusRow={
              <Select value={selected ? workspaceKey(selected) : null} onValueChange={setPickedId}>
                <SelectTrigger
                  size="xs"
                  className="w-auto min-w-36 max-w-64"
                  aria-label="Workspace"
                >
                  <SelectValue>
                    {selected ? workspaceDisplayName(selected) : "Pick a workspace"}
                    {selected?.loginLabel && !selected.current ? ` · ${selected.loginLabel}` : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false} popupClassName="max-w-72">
                  {workspaces.map((workspace) => (
                    <SelectItem key={workspaceKey(workspace)} value={workspaceKey(workspace)}>
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{workspaceDisplayName(workspace)}</span>
                          {workspace.loginLabel ? (
                            <span className="block truncate text-xs text-muted-foreground">
                              {workspace.loginLabel}
                            </span>
                          ) : null}
                        </span>
                        {workspace.current ? (
                          <span className="text-xs text-muted-foreground">In use</span>
                        ) : null}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </>
      ) : null}
      {canAdd ? (
        <ProviderConnectFlow
          instanceId={props.instanceId}
          flow="add-account"
          displayName={props.displayName}
          actionLabel="Add ChatGPT login"
          command=""
          surface="browser"
          offerCommandFallback={false}
          buttonVariant="outline"
          description="Keeps your current login in use."
        />
      ) : null}
    </div>
  );
}

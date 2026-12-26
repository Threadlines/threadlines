import type { EnvironmentId } from "@threadlines/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import {
  cancelPendingRelayJoin,
  reconnectSavedEnvironment,
  type SavedEnvironmentRecord,
  type SavedEnvironmentRuntimeState,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "../../timestampFormat";
import { resolveServerConfigVersionMismatch } from "../../versionSkew";
import { useDirectConnection } from "../directConnection";
import { disconnectComputer } from "../disconnectComputer";
import {
  ConnectionStatusDot,
  formatAccessTimestamp,
} from "../settings/connections/ConnectionStatusDot";
import { openConnectComputerDialog } from "../settings/connections/JoinComputerDialog";
import { formatDesktopSshTarget } from "../settings/connections/sshTarget";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import { ComputerRetry } from "./ComputerRetry";
import { savedComputerProblem } from "./fleet.logic";
import { savedComputerNeedsNewCode } from "./savedComputerConnection";

/** "Connected for 3m", or "Connected just now" in its first seconds. */
function connectedForLabel(since: string, nowMs: number): string {
  const elapsed = formatElapsedDurationLabel(since, nowMs);
  return elapsed === "just now" ? "Connected just now" : `Connected for ${elapsed}`;
}

function statusTooltip(
  runtime: SavedEnvironmentRuntimeState | null,
  record: SavedEnvironmentRecord,
  nowMs: number,
): string | null {
  const connectionState = runtime?.connectionState ?? "disconnected";
  if (connectionState === "connected") {
    const connectedAt = runtime?.connectedAt ?? record.lastConnectedAt;
    return connectedAt ? connectedForLabel(connectedAt, nowMs) : null;
  }
  if (connectionState === "connecting") return null;
  if (connectionState === "error") {
    return runtime?.lastError ?? "An unknown connection error occurred.";
  }
  return record.lastConnectedAt
    ? `Last connected at ${formatAccessTimestamp(record.lastConnectedAt)}`
    : "Not connected yet.";
}

async function runConnectionAction(
  action: () => Promise<void>,
  failure: { readonly title: `Couldn't ${string}` },
): Promise<void> {
  try {
    await action();
  } catch (error) {
    toastManager.add(
      failureNotice({
        title: failure.title,
        error,
      }),
    );
  }
}

/**
 * A saved computer's Connection group on its Fleet page: every piece of the
 * row Settings › Connections used to show. Its
 * live state, how this app reaches it (the route, the SSH target), when it
 * was last connected and the last problem in plain words; a version warning;
 * Disconnect, which keeps it saved and takes its threads out of the app;
 * Connect once it is disconnected; Reconnect while it is out of reach;
 * "Connect again with a new code" once that computer removed this app's access
 * or its sign-in ended; and while it is still being added, the number to
 * compare and Cancel.
 */
export function ComputerConnectionGroup({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const nowMs = useRelativeTimeTick(30_000);
  const record = useSavedEnvironmentRegistryStore((state) => state.byId[environmentId] ?? null);
  const runtime = useSavedEnvironmentRuntimeStore((state) => state.byId[environmentId] ?? null);
  const [busy, setBusy] = useState<"connect" | "cancel" | null>(null);
  const direct = useDirectConnection(record, { atDailyLimit: runtime?.relayIssue === "limit" });
  if (record === null) return null;

  const relayLink = record.relay && "version" in record.relay ? record.relay : null;
  const pending = relayLink?.pendingRequest ?? null;
  const connectionState = runtime?.connectionState ?? "disconnected";
  const isConnected = connectionState === "connected";
  const isConnecting = connectionState === "connecting" || busy === "connect";
  const isWaitingToReconnect =
    !isConnected && !isConnecting && runtime?.waitingToReconnect === true;
  // Disconnected by the user: nothing to report until they connect it again.
  const isDisconnected = !isConnected && !isConnecting && record.disconnectedByUser === true;
  const displayLabel = record.label.trim() || runtime?.descriptor?.label || "this computer";
  const versionMismatch = resolveServerConfigVersionMismatch(runtime?.serverConfig);
  // A computer that no longer takes this app's sign-in needs a new code, not a retry.
  const needsNewCode = savedComputerNeedsNewCode(record, runtime);

  const problem = pending || isConnecting ? null : savedComputerProblem(record, runtime);
  const accessRemoved = runtime?.relayIssue === "access-removed";
  const dotClassName = pending
    ? "bg-amber-400"
    : isConnected
      ? "bg-success"
      : connectionState === "connecting"
        ? "bg-warning"
        : isDisconnected
          ? "bg-muted-foreground/40"
          : connectionState === "error" || runtime?.authState === "requires-auth"
            ? "bg-destructive"
            : "bg-muted-foreground/40";

  const title = pending
    ? "Waiting for approval"
    : needsNewCode && !isDisconnected
      ? accessRemoved
        ? "Access removed"
        : "Sign-in ended"
      : isConnected
        ? "Connected"
        : isConnecting
          ? "Connecting"
          : isDisconnected
            ? "Disconnected"
            : isWaitingToReconnect
              ? "Waiting to retry"
              : "Not connected";
  // How this app reaches it while connected, as the page's header says it.
  const route = !isConnected
    ? null
    : runtime?.route === "direct"
      ? "On your network"
      : runtime?.route === "relay"
        ? "Through the relay"
        : record.relay && !relayLink
          ? "Old phone link"
          : null;
  const lastConnected = record.lastConnectedAt
    ? `Last connected ${formatRelativeTimeLabel(record.lastConnectedAt, nowMs)}`
    : "Not connected yet";
  const description = pending
    ? pending.matchNumber
      ? `Waiting for ${displayLabel} to allow this app. Check it shows ${pending.matchNumber}.`
      : `Waiting for ${displayLabel} to allow this app.`
    : [
        isConnected
          ? runtime?.connectedAt
            ? connectedForLabel(runtime.connectedAt, nowMs)
            : "Connected now"
          : lastConnected,
        route,
        record.desktopSsh ? `SSH ${formatDesktopSshTarget(record.desktopSsh)}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
  const lastError =
    !isConnected &&
    !isDisconnected &&
    !pending &&
    (!problem || runtime?.relayIssue === "limit" || problem.retry?.kind === "socket")
      ? (runtime?.lastError ?? null)
      : null;
  const showsDirect =
    direct.available &&
    !(isConnected && runtime?.route === "direct") &&
    !pending &&
    !needsNewCode &&
    !isDisconnected &&
    runtime?.replacedByAnotherWindow !== true;

  const controls = pending ? (
    <Button
      size="xs"
      variant="outline"
      disabled={busy !== null}
      onClick={() => {
        setBusy("cancel");
        void runConnectionAction(() => cancelPendingRelayJoin(environmentId), {
          title: "Couldn't cancel",
        }).finally(() => setBusy(null));
      }}
    >
      Cancel
    </Button>
  ) : (
    <span className="flex flex-wrap items-center gap-2">
      {isDisconnected ? null : (
        <Button
          size="xs"
          variant="outline"
          data-testid="fleet-disconnect"
          onClick={() => void disconnectComputer(environmentId)}
        >
          Disconnect
        </Button>
      )}
      {isConnected ? null : needsNewCode ? (
        <Button size="xs" variant="outline" onClick={openConnectComputerDialog}>
          Connect again with a new code
        </Button>
      ) : (
        <Button
          size="xs"
          variant="outline"
          data-testid="fleet-connect"
          disabled={isConnecting}
          onClick={() => {
            setBusy("connect");
            void runConnectionAction(() => reconnectSavedEnvironment(environmentId), {
              title: "Couldn't connect",
            }).finally(() => setBusy(null));
          }}
        >
          {isConnecting
            ? "Connecting…"
            : isDisconnected
              ? "Connect"
              : runtime?.replacedByAnotherWindow
                ? "Reconnect here"
                : "Reconnect"}
        </Button>
      )}
    </span>
  );

  return (
    <SettingsSection place="fleet.connection" data-testid="fleet-connection-group">
      <SettingsRow
        title={
          <span className="flex items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={statusTooltip(runtime, record, nowMs)}
              dotClassName={dotClassName}
              pingClassName={isConnecting && !pending ? "bg-warning/60 duration-2000" : null}
            />
            {title}
          </span>
        }
        description={
          <>
            {problem && runtime?.relayIssue !== "limit" && (
              <span className="block wrap-anywhere">{problem.reason}</span>
            )}
            {description}
            {problem?.retry && (
              <>
                {" "}
                · <ComputerRetry {...problem.retry} />
              </>
            )}
          </>
        }
        status={
          lastError || versionMismatch ? (
            <span className="flex flex-col gap-1">
              {lastError ? (
                <span className="text-destructive-foreground">
                  {lastError}
                  {runtime?.relayIssue === "limit" && !showsDirect ? ` ${direct.advice}` : null}
                </span>
              ) : null}
              {versionMismatch ? (
                <span className="flex items-center gap-1 text-warning">
                  <TriangleAlertIcon className="size-3.5 shrink-0" />
                  It runs Threadlines {versionMismatch.serverVersion} and this app runs{" "}
                  {versionMismatch.clientVersion}. Update both if things act up.
                </span>
              ) : null}
            </span>
          ) : null
        }
        control={controls}
      />
      {showsDirect ? (
        <SettingsRow
          place="fleet.directConnection"
          description={direct.advice}
          control={
            direct.connect ? (
              <Button size="xs" variant="outline" disabled={direct.asking} onClick={direct.connect}>
                {direct.asking ? "Connecting…" : "Connect on this network"}
              </Button>
            ) : null
          }
        />
      ) : null}
    </SettingsSection>
  );
}

import type { EnvironmentId } from "@threadlines/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { APP_DISPLAY_NAME } from "../branding";
import {
  markRelaySavedEnvironmentLinkExpired,
  markRelayV2AccessRemoved,
  readRelayDeviceCredentials,
  readSavedEnvironmentBearerToken,
  reconnectSavedEnvironment,
  savedEnvironmentSignInEndedMessage,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  wakeRelayEnvironmentIfHostOnline,
  type SavedEnvironmentRecord,
  type SavedEnvironmentRuntimeState,
} from "../environments/runtime";
import { savedRetryDelayMs } from "../environments/runtime/savedRetryPolicy";
import { probeRelayDeviceStatus, type RelayDeviceStatusProbe } from "../relayDevice";
import {
  assessRelaySessionProbe,
  probeRelaySessionStatus,
  type RelaySessionStatusProbe,
} from "../relaySessionStatus";
import { useStore } from "../store";
import { resolveThreadRouteRef } from "../threadRoutes";
import { useDirectConnection } from "./directConnection";
import { connectComputer } from "./disconnectComputer";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";

// Hides the overlay during the initial connect and brief reconnect blips so
// it only takes over the screen when the connection is genuinely gone.
export const OVERLAY_INITIAL_GRACE_MS = 1_500;
export const OVERLAY_RECONNECT_GRACE_MS = 4_000;
const RELAY_STATUS_PROBE_INTERVAL_MS = 10_000;

export type SavedEnvironmentOverlayPhase =
  | "hidden"
  | "disconnected-by-user"
  | "retries-paused"
  | "replaced"
  | "connecting"
  | "reconnecting"
  | "desktop-offline"
  | "browser-offline"
  | "link-expired"
  | "access-removed"
  | "daily-limit"
  | "relay-busy"
  | "awaiting-approval";

export interface SavedEnvironmentOverlayInput {
  readonly connectionState: SavedEnvironmentRuntimeState["connectionState"];
  readonly authState: SavedEnvironmentRuntimeState["authState"];
  readonly online: boolean;
  readonly hasConnectedThisLoad: boolean;
  readonly msSinceDisconnect: number;
  /** Old (v1) phone-link session probe. */
  readonly probe: RelaySessionStatusProbe | null;
  /** "Connect a device" (v2) device probe. */
  readonly deviceProbe?: RelayDeviceStatusProbe | null;
  /** Why the relay closed the last connection, which is known before the next probe. */
  readonly relayIssue: SavedEnvironmentRuntimeState["relayIssue"];
  /** A code join still waiting for the host to click Allow. */
  readonly awaitingApproval?: boolean;
  /** The user disconnected it, so it stays disconnected until they connect. */
  readonly disconnectedByUser?: boolean;
  readonly retriesPaused?: boolean;
  /** Another window or tab replaced this device's relay connection (`4001`). */
  readonly replacedByAnotherWindow?: boolean;
}

export function deriveSavedEnvironmentOverlayPhase(
  input: SavedEnvironmentOverlayInput,
): SavedEnvironmentOverlayPhase {
  if (input.connectionState === "connected") {
    return "hidden";
  }

  if (input.awaitingApproval) {
    return "awaiting-approval";
  }

  const probeAssessment = assessRelaySessionProbe(input.probe);
  const device = input.deviceProbe ?? null;

  // Terminal states surface immediately; waiting out the grace period would
  // just delay telling the user they need to re-pair.
  if (device?.kind === "status" && device.status.revoked) {
    return "access-removed";
  }
  if (
    input.authState === "requires-auth" ||
    probeAssessment === "link-invalid" ||
    device?.kind === "unauthorized"
  ) {
    return "link-expired";
  }
  // After the states only a new pairing fixes, which Connect cannot.
  if (input.disconnectedByUser) {
    return "disconnected-by-user";
  }
  if (input.replacedByAnotherWindow) {
    return "replaced";
  }
  if (input.retriesPaused) return "retries-paused";
  if (device?.kind === "status" ? device.status.limited : input.relayIssue === "limit") {
    return "daily-limit";
  }
  if (device?.kind === "status" && device.status.relayBusy) {
    return "relay-busy";
  }

  const graceMs = input.hasConnectedThisLoad
    ? OVERLAY_RECONNECT_GRACE_MS
    : OVERLAY_INITIAL_GRACE_MS;
  if (input.msSinceDisconnect < graceMs) {
    return "hidden";
  }

  if (!input.online) {
    return "browser-offline";
  }

  if (
    probeAssessment === "desktop-offline" ||
    (device?.kind === "status" && !device.status.hostOnline)
  ) {
    return "desktop-offline";
  }

  return input.hasConnectedThisLoad ? "reconnecting" : "connecting";
}

interface OverlayCopy {
  readonly title: string;
  readonly description: string;
  readonly showSpinner: boolean;
  readonly showRetry: boolean;
  /** The retry button's word when it is not "Retry now". */
  readonly retryLabel?: string;
}

export function describeSavedEnvironmentOverlay(
  phase: Exclude<SavedEnvironmentOverlayPhase, "hidden">,
  input: {
    readonly label: string;
    readonly isRelay: boolean;
    readonly matchNumber?: string;
    /** How to reach the computer without the relay, from `directConnectionAdvice`. */
    readonly directAdvice?: string;
  },
): OverlayCopy {
  const target = input.isRelay ? "your computer" : input.label;
  switch (phase) {
    case "retries-paused":
      return {
        title: "Automatic retries paused",
        description: `Threadlines couldn't reach ${input.label} for 24 hours. Try again when it's available.`,
        showSpinner: false,
        showRetry: true,
      };
    case "disconnected-by-user":
      return {
        title: `Disconnected from ${input.label}`,
        description: "You disconnected it, so it stays that way until you connect again.",
        showSpinner: false,
        showRetry: true,
        retryLabel: "Connect",
      };
    case "replaced":
      return {
        title: "Connected in another window",
        description: `Another window or tab took over the connection to ${input.label}.`,
        showSpinner: false,
        showRetry: true,
        retryLabel: "Reconnect here",
      };
    case "awaiting-approval":
      return {
        title: `Waiting for ${input.label}`,
        description: input.matchNumber
          ? `On your computer, check that it shows ${input.matchNumber}, then click Allow.`
          : "On your computer, click Allow.",
        showSpinner: true,
        showRetry: false,
      };
    case "connecting":
      return {
        title: `Connecting to ${input.label}`,
        description: input.isRelay
          ? "Reaching your computer through the Threadlines relay."
          : "Reaching this backend.",
        showSpinner: true,
        showRetry: false,
      };
    case "reconnecting":
      return {
        title: "Connection lost",
        description: `Reconnecting to ${target} automatically. You can keep this page open — it will resume on its own.`,
        showSpinner: true,
        showRetry: true,
      };
    case "desktop-offline":
      return {
        title: `Can't reach ${input.isRelay ? "your computer" : input.label}`,
        description: `${input.label} may be asleep, off, or offline. Open Threadlines on it and this page will reconnect on its own.`,
        showSpinner: true,
        showRetry: true,
      };
    case "access-removed":
      return {
        title: `${input.label} removed this device`,
        description:
          "To connect again, open Threadlines on your computer, go to Settings › Connections › Connect a device, and scan the new QR code.",
        showSpinner: false,
        showRetry: false,
      };
    case "daily-limit":
      return {
        title: "Today's relay allowance is used up",
        description: [
          `${input.label} used its free relay time for today. It resets at midnight UTC.`,
          input.directAdvice,
        ]
          .filter(Boolean)
          .join(" "),
        showSpinner: false,
        showRetry: true,
      };
    case "relay-busy":
      return {
        title: "The relay is busy",
        description: "Too many people are using the free relay today. Try again later.",
        showSpinner: false,
        showRetry: true,
      };
    case "browser-offline":
      return {
        title: "You're offline",
        description: "Waiting for a network connection on this device.",
        showSpinner: true,
        showRetry: false,
      };
    case "link-expired":
      return {
        title: input.isRelay ? "This link doesn't work anymore" : "Sign-in ended",
        description: input.isRelay
          ? "On your computer, open Threadlines, go to Settings › Connections › Connect a device, and scan the new QR code."
          : savedEnvironmentSignInEndedMessage({ label: input.label }),
        showSpinner: false,
        showRetry: false,
      };
  }
}

/**
 * Full-screen connection surface for hosted (phone) sessions, where the saved
 * environment is the only content source. Without it, a dead relay session
 * renders as an empty shell with no messaging at all.
 *
 * It speaks for the computer on screen: a thread address names its own, which
 * on a phone paired with several need not be the active one, and may not be
 * saved in this browser at all (a link copied from another browser, which the
 * thread page explains itself).
 */
export function SavedEnvironmentConnectionOverlay() {
  const routeEnvironmentId = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params)?.environmentId ?? null,
  });
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const shownEnvironmentId = routeEnvironmentId ?? activeEnvironmentId;
  // Keyed so the probes, grace timer and expiry handling start fresh for each
  // computer instead of carrying one computer's answers over to the next.
  return (
    <ComputerConnectionOverlay
      key={shownEnvironmentId ?? ""}
      shownEnvironmentId={shownEnvironmentId}
    />
  );
}

function ComputerConnectionOverlay({
  shownEnvironmentId,
}: {
  shownEnvironmentId: EnvironmentId | null;
}) {
  const record: SavedEnvironmentRecord | null = useSavedEnvironmentRegistryStore((state) =>
    shownEnvironmentId === null ? null : (state.byId[shownEnvironmentId] ?? null),
  );
  const runtime: SavedEnvironmentRuntimeState | null = useSavedEnvironmentRuntimeStore((state) =>
    shownEnvironmentId === null ? null : (state.byId[shownEnvironmentId] ?? null),
  );

  // With another computer to use, one the user disconnected doesn't cover the
  // app: its own page says so and offers Connect.
  const hasOtherComputers = useSavedEnvironmentRegistryStore(
    (state) => Object.keys(state.byId).length > 1,
  );

  if (record === null || runtime?.connectionState === "connected") return null;
  if (record.disconnectedByUser && hasOtherComputers) return null;
  return <OfflineComputerOverlay record={record} runtime={runtime} />;
}

function OfflineComputerOverlay({
  record,
  runtime,
}: {
  record: SavedEnvironmentRecord;
  runtime: SavedEnvironmentRuntimeState | null;
}) {
  const shownEnvironmentId = record.environmentId;
  const connectionState = runtime?.connectionState ?? "disconnected";
  const hasConnectedThisLoad = runtime?.connectedAt != null;
  const relay = record.relay ?? null;
  const [msSinceDisconnect, setMsSinceDisconnect] = useState(0);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const [probe, setProbe] = useState<RelaySessionStatusProbe | null>(null);
  const [deviceProbe, setDeviceProbe] = useState<RelayDeviceStatusProbe | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const expiredHandledRef = useRef(false);
  const navigate = useNavigate();
  const direct = useDirectConnection(record, { atDailyLimit: true });
  const disconnectedComputers = useSavedEnvironmentRegistryStore(
    useShallow((state) =>
      Object.values(state.byId).filter(
        (computer) =>
          computer.disconnectedByUser && computer.environmentId !== record.environmentId,
      ),
    ),
  );

  useEffect(() => {
    const syncOnline = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);

  // The grace period needs one update, even on a page left open for days.
  useEffect(() => {
    const grace = hasConnectedThisLoad ? OVERLAY_RECONNECT_GRACE_MS : OVERLAY_INITIAL_GRACE_MS;
    const timer = window.setTimeout(() => setMsSinceDisconnect(grace), grace);
    return () => window.clearTimeout(timer);
  }, [hasConnectedThisLoad]);

  const relayOrigin = relay?.relayOrigin ?? null;
  const relaySessionId = relay && "sessionId" in relay ? relay.sessionId : null;
  const pendingApproval = relay && "version" in relay ? (relay.pendingRequest ?? null) : null;
  const relayDevice =
    relay && "version" in relay && !relay.pendingRequest
      ? { hostId: relay.hostId, deviceId: relay.deviceId }
      : null;
  const relayHostId = relayDevice?.hostId ?? null;
  const relayDeviceId = relayDevice?.deviceId ?? null;
  const retriesPaused = runtime?.retriesPaused === true;
  const terminalProbe =
    (deviceProbe?.kind === "status" && deviceProbe.status.revoked) ||
    deviceProbe?.kind === "unauthorized" ||
    assessRelaySessionProbe(probe) === "link-invalid";
  const shouldProbe =
    relayOrigin !== null &&
    (relaySessionId !== null || relayDeviceId !== null) &&
    record.disconnectedByUser !== true &&
    runtime?.replacedByAnotherWindow !== true &&
    runtime?.authState !== "requires-auth" &&
    !terminalProbe &&
    online;

  useEffect(() => {
    if (!shouldProbe || !relayOrigin) {
      return;
    }

    let disposed = false;
    let inFlight = false;
    let wasOnline = false;
    let timer: number | undefined;
    const controller = new AbortController();
    const runProbe = async () => {
      if (disposed || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        if (relayHostId && relayDeviceId) {
          // Only the relay secret goes to the relay; the device's end-to-end
          // key stays on this device.
          const credentials = await readRelayDeviceCredentials(shownEnvironmentId).catch(
            () => null,
          );
          if (!credentials || disposed) return;
          const result = await probeRelayDeviceStatus({
            relayOrigin,
            hostId: relayHostId,
            deviceId: relayDeviceId,
            deviceSecret: credentials.deviceSecret,
            signal: controller.signal,
          });
          if (disposed) return;
          setDeviceProbe(result);
          const hostOnline =
            result.kind === "status" &&
            result.status.hostOnline &&
            !result.status.revoked &&
            !result.status.limited &&
            !result.status.relayBusy;
          if (hostOnline && !wasOnline) {
            wakeRelayEnvironmentIfHostOnline(shownEnvironmentId);
          }
          wasOnline = hostOnline;
          return;
        }
        const token = await readSavedEnvironmentBearerToken(shownEnvironmentId).catch(() => null);
        if (!token || disposed || !relaySessionId) return;
        const result = await probeRelaySessionStatus({
          relayOrigin,
          sessionId: relaySessionId,
          token,
          signal: controller.signal,
        });
        if (!disposed) {
          setProbe(result);
          const hostOnline = assessRelaySessionProbe(result) === "desktop-connected";
          if (hostOnline && !wasOnline) wakeRelayEnvironmentIfHostOnline(shownEnvironmentId);
          wasOnline = hostOnline;
        }
      } finally {
        inFlight = false;
        if (!disposed && !retriesPaused) {
          const start =
            useSavedEnvironmentRuntimeStore.getState().byId[shownEnvironmentId]?.retryStartedAtMs;
          const delay = savedRetryDelayMs(
            start == null ? 0 : Date.now() - start,
            RELAY_STATUS_PROBE_INTERVAL_MS,
          );
          timer = window.setTimeout(() => void runProbe(), delay);
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        window.clearTimeout(timer);
        void runProbe();
      }
    };

    if (!retriesPaused) void runProbe();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [
    shouldProbe,
    shownEnvironmentId,
    relayOrigin,
    relaySessionId,
    relayHostId,
    relayDeviceId,
    retriesPaused,
  ]);

  const phase = deriveSavedEnvironmentOverlayPhase({
    connectionState,
    authState: runtime?.authState ?? "unknown",
    online,
    hasConnectedThisLoad,
    msSinceDisconnect,
    probe,
    deviceProbe,
    relayIssue: runtime?.relayIssue ?? null,
    awaitingApproval: pendingApproval !== null,
    disconnectedByUser: record.disconnectedByUser === true,
    retriesPaused,
    replacedByAnotherWindow: runtime?.replacedByAnotherWindow === true,
  });

  useEffect(() => {
    if (phase !== "link-expired" && phase !== "access-removed") {
      expiredHandledRef.current = false;
      return;
    }
    if (expiredHandledRef.current) {
      return;
    }
    expiredHandledRef.current = true;
    if (runtime?.authState === "requires-auth") {
      return;
    }
    if (relaySessionId !== null) {
      // Stop the transport from retrying a handshake that can never succeed.
      void markRelaySavedEnvironmentLinkExpired(shownEnvironmentId);
    } else if (relayDeviceId !== null) {
      markRelayV2AccessRemoved(shownEnvironmentId);
    }
  }, [phase, shownEnvironmentId, relaySessionId, relayDeviceId, runtime?.authState]);

  if (phase === "hidden") {
    return null;
  }

  const copy = describeSavedEnvironmentOverlay(phase, {
    label: record.label,
    isRelay: relay !== null,
    directAdvice: direct.advice,
    ...(pendingApproval ? { matchNumber: pendingApproval.matchNumber } : {}),
  });
  const connectOnThisNetwork = phase === "daily-limit" ? direct.connect : null;

  const handleRetry = () => {
    if (isRetrying) {
      return;
    }
    setIsRetrying(true);
    setProbe(null);
    setDeviceProbe(null);
    void reconnectSavedEnvironment(shownEnvironmentId)
      .catch(() => undefined)
      .finally(() => setIsRetrying(false));
  };

  const switchTo = (environmentId: EnvironmentId) => {
    useStore.getState().setActiveEnvironmentId(environmentId);
    // Away from a thread on this computer, which would keep it on screen.
    void navigate({ to: "/" });
    connectComputer(environmentId);
  };

  return (
    <div className="window-gutters fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-background py-10 text-foreground [--side-gutter:--spacing(4)] sm:[--side-gutter:--spacing(6)]">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-amber-500)_12%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>

      <section className="relative w-full max-w-xl rounded-2xl border border-border/80 bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {APP_DISPLAY_NAME}
        </p>
        <div className="mt-3 flex items-center gap-3">
          {copy.showSpinner ? <Spinner className="size-5 shrink-0 text-muted-foreground" /> : null}
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{copy.title}</h1>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{copy.description}</p>

        {runtime?.lastError &&
        phase !== "link-expired" &&
        phase !== "replaced" &&
        phase !== "access-removed" &&
        phase !== "daily-limit" ? (
          <div className="mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
            {runtime.lastError}
          </div>
        ) : null}

        <div className="mt-6 flex flex-wrap gap-2">
          {connectOnThisNetwork ? (
            <Button disabled={direct.asking} onClick={connectOnThisNetwork} size="sm">
              {direct.asking ? "Connecting…" : "Connect on this network"}
            </Button>
          ) : null}
          {copy.showRetry ? (
            <Button
              disabled={isRetrying}
              onClick={handleRetry}
              size="sm"
              variant={connectOnThisNetwork ? "outline" : "default"}
            >
              {isRetrying ? "Retrying..." : (copy.retryLabel ?? "Retry now")}
            </Button>
          ) : null}
          <Button onClick={() => window.location.reload()} size="sm" variant="outline">
            Reload app
          </Button>
          {/* This covers the rest of the app, so the way back to them is here. */}
          {disconnectedComputers.map((computer) => (
            <Button
              key={computer.environmentId}
              onClick={() => switchTo(computer.environmentId)}
              size="sm"
              variant="outline"
            >
              <span className="truncate">Connect {computer.label}</span>
            </Button>
          ))}
        </div>
      </section>
    </div>
  );
}

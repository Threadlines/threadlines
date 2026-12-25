import { Link } from "@tanstack/react-router";
import {
  DownloadIcon,
  Link2OffIcon,
  LoaderCircleIcon,
  MonitorIcon,
  RefreshCwIcon,
  SmartphoneIcon,
  UnplugIcon,
  WifiOffIcon,
} from "lucide-react";
import type { EnvironmentId, ScopedThreadRef } from "@threadlines/contracts";
import { type ReactNode, useEffect, useState } from "react";

import { APP_BASE_NAME, APP_DISPLAY_NAME, DESKTOP_DOWNLOAD_URL } from "../branding";
import { desktopAppThreadLink, tryDesktopAppLinkOnce } from "../desktopAppLinks";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { cn } from "../lib/utils";
import { connectComputer } from "./disconnectComputer";
import { openConnectComputerDialog } from "./settings/connections/JoinComputerDialog";
import { CONNECTIONS_SETTINGS_SECTION_PATH } from "./settings/settingsPaths";
import { Button } from "./ui/button";
import { NativePairingActionsSlot } from "../native/nativeComponents";
import { IS_NATIVE_SHELL } from "../native/platform";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset, SidebarOpenTrigger } from "./ui/sidebar";

/**
 * Full-content status surfaces for sessions that cannot show the app yet: the
 * hosted (phone) app waiting on its relay bootstrap, a freshly paired browser
 * waiting on its first workspace snapshot, and a device whose access was taken
 * away. Routes render these instead of an empty shell that reads as "you have
 * nothing here".
 */
function ConnectionStatusState({
  icon,
  title,
  description,
  detail,
  body,
  action,
  chrome = "sidebar-inset",
}: {
  icon: ReactNode;
  title: string;
  description: string;
  detail?: string;
  /** Full-width content between the description and the action. */
  body?: ReactNode;
  action?: ReactNode;
  /**
   * `sidebar-inset` is for states a route renders inside the app shell, where
   * the sidebar is still there to navigate away to. `standalone` is for states
   * that replace the whole app, which have no sidebar to open and must not
   * depend on one being mounted.
   */
  chrome?: "sidebar-inset" | "standalone";
}) {
  const Shell = chrome === "standalone" ? StandaloneShell : SidebarInsetShell;

  return (
    <Shell>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <header
          className={cn(
            "border-b border-border px-3 py-2 transition-[padding-left] duration-200 ease-linear motion-reduce:transition-none sm:px-5 sm:py-3",
          )}
        >
          <div className="flex items-center gap-2">
            {chrome === "sidebar-inset" ? <SidebarOpenTrigger className="size-7 shrink-0" /> : null}
            <span className="text-sm font-medium text-foreground desktop:text-muted-foreground/60">
              {APP_DISPLAY_NAME}
            </span>
          </div>
        </header>

        <Empty className="flex-1">
          <div className="w-full max-w-xl rounded-3xl border border-border/55 bg-card/20 px-8 py-12 shadow-sm/5">
            <EmptyHeader className="max-w-none">
              <div className="mx-auto mb-5 flex size-11 items-center justify-center rounded-xl border border-border/70 bg-background/70 text-muted-foreground">
                {icon}
              </div>
              <EmptyTitle className="text-xl text-foreground">{title}</EmptyTitle>
              <EmptyDescription className="mt-2 text-sm leading-relaxed text-muted-foreground/78">
                {description}
              </EmptyDescription>
              {detail ? (
                <p className="mx-auto mt-3 max-w-md text-xs leading-relaxed text-muted-foreground/62">
                  {detail}
                </p>
              ) : null}
              {body}
              {action ? <div className="mt-6 flex justify-center">{action}</div> : null}
            </EmptyHeader>
          </div>
        </Empty>
      </div>
    </Shell>
  );
}

function SidebarInsetShell({ children }: { children: ReactNode }) {
  return (
    <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
      {children}
    </SidebarInset>
  );
}

function StandaloneShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-[calc(100dvh-var(--safe-area-top))] min-h-0 flex-col overflow-hidden overscroll-y-none bg-background text-foreground">
      {children}
    </div>
  );
}

export function HostedStaticLoadingState({ label }: { label: string | null }) {
  return (
    <ConnectionStatusState
      icon={<LoaderCircleIcon className="size-5 animate-spin" />}
      title="Loading your desktop"
      description={
        label
          ? `Connecting to ${label} and loading projects and threads.`
          : "Connecting to your desktop and loading projects and threads."
      }
      detail="This can take a few seconds after pairing while the relay opens and the first workspace snapshot arrives."
    />
  );
}

/**
 * What a browser paired directly to a computer sees between "the socket is up"
 * and "the first workspace snapshot arrived". Without it the index route falls
 * straight through to the cold-start empty state, so a phone that just scanned
 * a QR code is told it has no projects a second before its projects appear.
 */
export function WorkspaceLoadingState() {
  return (
    <ConnectionStatusState
      icon={<LoaderCircleIcon className="size-5 animate-spin" />}
      title="Loading your workspace"
      description="Connected. Loading projects and threads."
      detail="This takes a moment after pairing, while the first workspace snapshot arrives."
    />
  );
}

/**
 * What a device sees once the computer revokes its access. The socket is gone
 * for good, so this replaces the app shell rather than sitting behind a
 * reconnect spinner that can never succeed.
 */
export function AccessRemovedState() {
  return (
    <ConnectionStatusState
      chrome="standalone"
      icon={<WifiOffIcon className="size-5" />}
      title="Access removed"
      description="This device was disconnected from the computer. Pair again to reconnect."
      detail="On the computer, open Settings, then Connections, then Connect a device to pair again."
      action={
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          <RefreshCwIcon className="size-3.5" />
          Reload
        </Button>
      }
    />
  );
}

/**
 * The root error screen while it recovers a page that outlived its build
 * (staleBuild.ts): checking the app can be reached, then reloading. It
 * replaces the whole app, since the error took the shell down.
 */
export function AppReloadingState() {
  return (
    <ConnectionStatusState
      chrome="standalone"
      icon={<LoaderCircleIcon className="size-5 animate-spin" />}
      title="Loading the latest version"
      description={`${APP_BASE_NAME} changed while this page was open.`}
    />
  );
}

/**
 * The same failure when the page can't reload on its own: the app can't be
 * reached (the page reloads once it can), or this reload already ran and the
 * page failed again.
 */
export function AppReloadNeededState({ unreachable }: { unreachable: boolean }) {
  return (
    <ConnectionStatusState
      chrome="standalone"
      icon={unreachable ? <WifiOffIcon className="size-5" /> : <RefreshCwIcon className="size-5" />}
      title={unreachable ? `Can't reach ${APP_BASE_NAME}` : `Part of ${APP_BASE_NAME} didn't load`}
      description={
        unreachable
          ? "Part of the app couldn't load. This page reloads by itself once it can connect again."
          : "Reloading usually fixes this. If it keeps happening, check your connection."
      }
      action={
        <Button size="sm" onClick={() => window.location.reload()}>
          <RefreshCwIcon className="size-3.5" />
          Reload
        </Button>
      }
    />
  );
}

export function HostedStaticConnectionErrorState({
  label,
  message,
}: {
  label: string | null;
  message: string | null;
}) {
  return (
    <ConnectionStatusState
      icon={<WifiOffIcon className="size-5" />}
      title="Could not load your desktop"
      description={
        label
          ? `${label} is paired, but this phone could not finish loading it.`
          : "This phone is paired, but could not finish loading the desktop app."
      }
      detail={
        message ??
        "Keep Threadlines open on your computer, then reload. If it still can't connect, open Settings › Connections › Connect a device there and scan the new QR code."
      }
      action={
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          <RefreshCwIcon className="size-3.5" />
          Reload
        </Button>
      }
    />
  );
}

/**
 * Whether an open chat shows {@link ComputerDisconnectedState} instead: from
 * when the user disconnects its computer until that computer's threads have
 * loaded again, so connecting it doesn't pass through an empty page.
 */
export function useComputerDisconnected(
  environmentId: EnvironmentId | null,
  threadsLoaded: boolean,
): boolean {
  const saved = useSavedEnvironmentRegistryStore((state) => {
    const record = environmentId === null ? undefined : state.byId[environmentId];
    return record === undefined ? null : record.disconnectedByUser ? "disconnected" : "in-use";
  });
  const [comingBack, setComingBack] = useState<EnvironmentId | null>(null);
  if (saved === "disconnected" && comingBack !== environmentId) {
    setComingBack(environmentId);
  } else if (saved !== "disconnected" && threadsLoaded && comingBack !== null) {
    setComingBack(null);
  }
  return (
    saved === "disconnected" ||
    (saved === "in-use" && !threadsLoaded && comingBack === environmentId)
  );
}

/** An open chat whose computer the user disconnected: where it went, and Connect. */
export function ComputerDisconnectedState({ environmentId }: { environmentId: EnvironmentId }) {
  const record = useSavedEnvironmentRegistryStore((state) => state.byId[environmentId] ?? null);
  const connectionState = useSavedEnvironmentRuntimeStore(
    (state) => state.byId[environmentId]?.connectionState,
  );
  const label = record?.label.trim() || "that computer";
  const isDisconnected = record?.disconnectedByUser === true;
  // Connected counts too: its threads are on their way.
  const isConnecting =
    !isDisconnected && (connectionState === "connecting" || connectionState === "connected");
  return (
    <ConnectionStatusState
      icon={
        isConnecting ? (
          <LoaderCircleIcon className="size-5 animate-spin" />
        ) : (
          <UnplugIcon className="size-5" />
        )
      }
      title={
        isDisconnected
          ? `Disconnected from ${label}`
          : isConnecting
            ? `Connecting to ${label}`
            : // It was connected again and that didn't work.
              `Not connected to ${label}`
      }
      description={
        isConnecting
          ? "This thread opens once you're connected."
          : "This thread is on that computer. Connect to see it."
      }
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={isConnecting}
          onClick={() => connectComputer(environmentId)}
        >
          {isConnecting ? "Connecting…" : "Connect"}
        </Button>
      }
    />
  );
}

/** The phone app with every computer disconnected: nothing to show until one is back. */
export function ComputersDisconnectedState({
  environmentIds,
}: {
  environmentIds: readonly EnvironmentId[];
}) {
  const recordById = useSavedEnvironmentRegistryStore((state) => state.byId);
  return (
    <ConnectionStatusState
      icon={<UnplugIcon className="size-5" />}
      title="No computer connected"
      description="You disconnected from your computers. Connect one to see its threads."
      action={
        <div className="flex flex-col items-stretch gap-2">
          {environmentIds.map((environmentId) => (
            <Button
              key={environmentId}
              size="sm"
              variant="outline"
              onClick={() => connectComputer(environmentId)}
            >
              Connect {recordById[environmentId]?.label ?? "computer"}
            </Button>
          ))}
        </div>
      }
    />
  );
}

const PAIRING_STEPS = [
  {
    id: "install",
    body: (
      <>
        On your computer, install {APP_BASE_NAME} from{" "}
        <a
          className="web-link font-mono"
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          threadlines.dev/download
        </a>
      </>
    ),
  },
  {
    id: "add-device",
    body: (
      <>
        In the desktop app, open{" "}
        <span className="font-medium text-foreground">
          Settings → Connections → Connect a device
        </span>
      </>
    ),
  },
  {
    id: "scan",
    body: <>Scan the QR code it shows with this phone&rsquo;s camera</>,
  },
] as const;

/** The same steps in the Android app, where the scanner is the button below. */
const NATIVE_PAIRING_STEPS = [
  PAIRING_STEPS[0],
  PAIRING_STEPS[1],
  {
    id: "scan",
    body: (
      <>
        Tap <span className="font-medium text-foreground">Scan QR code</span> below and point it at
        the code
      </>
    ),
  },
] as const;

/**
 * What a phone that has never paired sees.
 *
 * A phone cannot install the desktop app on itself, so there is no download
 * button here: its job is to receive a pairing, and the three steps name where
 * that pairing is minted. Scanning the QR code opens this page with the token
 * already filled in, so the one action is for people whose computer is in
 * another room.
 */
function HostedStaticPhoneOnboardingState() {
  return (
    <ConnectionStatusState
      icon={<SmartphoneIcon className="size-5" />}
      title="Pair with your computer"
      description={`${APP_BASE_NAME} runs on your computer; this phone connects to it.`}
      body={<PairingStepList steps={IS_NATIVE_SHELL ? NATIVE_PAIRING_STEPS : PAIRING_STEPS} />}
      action={
        IS_NATIVE_SHELL ? (
          <NativePairingActionsSlot />
        ) : (
          <Button size="sm" render={<Link to={CONNECTIONS_SETTINGS_SECTION_PATH} />}>
            I have a setup link
          </Button>
        )
      }
    />
  );
}

/** Numbered pairing steps, ruled like a settings list. */
function PairingStepList({
  steps,
}: {
  steps: ReadonlyArray<{ readonly id: string; readonly body: ReactNode }>;
}) {
  return (
    <ol className="mt-6 border-t border-border text-left">
      {steps.map((step, index) => (
        <li
          key={step.id}
          className="flex gap-3 border-b border-border py-3 text-sm text-muted-foreground"
        >
          <span className="pt-0.5 font-mono text-xs text-muted-foreground/62">{index + 1}</span>
          <span className="min-w-0">{step.body}</span>
        </li>
      ))}
    </ol>
  );
}

function linkPairingSteps(press: "tap" | "click") {
  return [
    {
      id: "connect-device",
      body: (
        <>
          On your computer, open{" "}
          <span className="font-medium text-foreground">
            Settings → Connections → Connect a device
          </span>
        </>
      ),
    },
    {
      id: "enter-code",
      body: (
        <>
          Here, {press} <span className="font-medium text-foreground">Enter code</span> and type the
          code it shows
        </>
      ),
    },
  ] as const;
}

const PHONE_LINK_PAIRING_STEPS = linkPairingSteps("tap");
const DESKTOP_LINK_PAIRING_STEPS = linkPairingSteps("click");

/** A browser driven by a mouse or trackpad: one on a computer, where the desktop app can be. */
const DESKTOP_POINTER_QUERY = "(hover: hover) and (pointer: fine)";

/**
 * The link that opens this thread in the desktop app, on a computer's browser
 * only (a phone has no desktop app to open). The first time the screen shows
 * for a thread, the browser is asked to open it straight away.
 */
function useDesktopAppThreadLink(threadRef: ScopedThreadRef | null): string | null {
  const desktopPointer = useMediaQuery(DESKTOP_POINTER_QUERY);
  const link = desktopPointer && threadRef ? desktopAppThreadLink(threadRef) : null;
  useEffect(() => {
    if (link !== null) tryDesktopAppLinkOnce(link);
  }, [link]);
  return link;
}

/**
 * What the hosted app shows for a link to a computer this browser hasn't
 * paired with: a thread address copied from another browser, or a link from
 * an assistant or a phone alert opened on a computer.
 *
 * Pairings live in the browser's own storage, so Safari and Chrome on the same
 * phone each pair separately. The code is the step that pairs this browser in
 * particular: a QR code opens in the phone's default browser, which may be the
 * other one. On a computer the thread is most likely on this very machine, so
 * opening it in the desktop app comes first and pairing second.
 */
export function HostedStaticLinkNotPairedState({
  pairedElsewhere,
  threadRef,
}: {
  /** Whether this browser is paired with some other computer. */
  pairedElsewhere: boolean;
  /** The thread the address names, which the desktop app can open. */
  threadRef: ScopedThreadRef | null;
}) {
  const appLink = useDesktopAppThreadLink(threadRef);
  const title = pairedElsewhere
    ? "This browser isn't paired with that computer"
    : "This browser isn't paired yet";
  const goToThreads = pairedElsewhere ? (
    <Button size="sm" variant="outline" render={<Link to="/" />}>
      Go to your threads
    </Button>
  ) : null;

  if (appLink !== null) {
    return (
      <ConnectionStatusState
        icon={<Link2OffIcon className="size-5" />}
        title={title}
        description={`Using ${APP_BASE_NAME} on this computer? Open the thread in the app.`}
        body={
          <>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" render={<a href={appLink} />}>
                Open in the {APP_BASE_NAME} app
              </Button>
              <Button size="sm" variant="outline" onClick={openConnectComputerDialog}>
                Enter code
              </Button>
              {goToThreads}
            </div>
            <PairingStepList steps={DESKTOP_LINK_PAIRING_STEPS} />
          </>
        }
      />
    );
  }

  return (
    <ConnectionStatusState
      icon={<Link2OffIcon className="size-5" />}
      title={title}
      description="Each browser keeps its own pairing, even on the same phone. Pair this one and the link opens here."
      body={<PairingStepList steps={PHONE_LINK_PAIRING_STEPS} />}
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" onClick={openConnectComputerDialog}>
            Enter code
          </Button>
          {goToThreads}
        </div>
      }
    />
  );
}

/**
 * The same cold start on a computer, where installing the desktop app is
 * something this browser's machine can actually do. The desktop app is the
 * only place that mints a setup link (Settings, then Connections, then Connect
 * a device), so the copy names that path rather than implying this browser can
 * start pairing on its own.
 */
function HostedStaticDesktopOnboardingState() {
  return (
    <ConnectionStatusState
      icon={<MonitorIcon className="size-5" />}
      title="Open the desktop app to get started"
      description="Threadlines runs on your computer. Install the desktop app there, then pair this browser so it can reach your projects and threads."
      detail="The desktop app creates the setup link: open Settings, then Connections, then Connect a device. Paste that link here to finish pairing."
      action={
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            size="sm"
            render={
              <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
                <DownloadIcon className="size-3.5" />
                Download the desktop app
              </a>
            }
          />
          <Button
            size="sm"
            variant="outline"
            render={<Link to={CONNECTIONS_SETTINGS_SECTION_PATH} />}
          >
            <SmartphoneIcon className="size-3.5" />
            Pair this browser
          </Button>
        </div>
      }
    />
  );
}

export function HostedStaticOnboardingState() {
  const isPhoneViewport = useMediaQuery("max-sm");
  return isPhoneViewport ? (
    <HostedStaticPhoneOnboardingState />
  ) : (
    <HostedStaticDesktopOnboardingState />
  );
}

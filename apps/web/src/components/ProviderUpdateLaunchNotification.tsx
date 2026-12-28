import { useNavigate } from "@tanstack/react-router";
import { DownloadIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProviderDriverKind, ProviderInstanceId } from "@threadlines/contracts";

import { ensureLocalApi } from "../localApi";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { useGettingStarted } from "../gettingStarted";
import { useLocalDayStartMs } from "../hooks/useLocalDayStartMs";
import { formatLocalCalendarDay } from "../lib/githubStarPrompt.logic";
import { useDismissedProviderUpdates } from "../providerUpdateDismissal";
import { trackProviderUpdates, useProviderUpdateRunStore } from "../providerUpdateRunStore";
import { useServerProviders } from "../rpc/serverState";
import { useStore } from "../store";
import { PROVIDER_ICON_BY_PROVIDER } from "./chat/providerIconUtils";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdatesToAnnounce,
  getProviderUpdatePromptView,
  providerUpdateCandidateKey,
  providerUpdateGroupKey,
  providerUpdateNotificationKey,
  shouldOpenProviderUpdatePrompt,
} from "./ProviderUpdateLaunchNotification.logic";
import { useHoldLaunchPromptsForSetup } from "./setup/firstRunGateState";
import { stackedThreadToast, toastManager } from "./ui/toast";

const seenProviderUpdateNotificationKeys = new Set<string>();
type ProviderUpdateToastId = ReturnType<typeof toastManager.add>;

type ProviderUpdateToastIconProvider = { readonly driver: ProviderDriverKind };

function ProviderUpdateToastBaseIcon({ provider }: { provider: ProviderDriverKind }) {
  const ProviderIcon = PROVIDER_ICON_BY_PROVIDER[provider];

  if (!ProviderIcon) {
    return <DownloadIcon aria-hidden="true" className="size-3.5 text-success" strokeWidth={2.5} />;
  }

  return <ProviderIcon aria-hidden="true" className="size-4" />;
}

function ProviderUpdateToastIcon({ provider }: { provider: ProviderDriverKind }) {
  const ProviderIcon = PROVIDER_ICON_BY_PROVIDER[provider];

  if (!ProviderIcon) {
    return (
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <DownloadIcon aria-hidden="true" className="size-4 text-success" strokeWidth={2.5} />
      </span>
    );
  }

  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      <ProviderIcon aria-hidden="true" className="relative z-0 size-4" />
      <span className="absolute -right-1 -bottom-1 z-10 inline-flex size-3 items-center justify-center rounded-full bg-popover">
        <DownloadIcon aria-hidden="true" className="size-2.5 text-success" strokeWidth={2.5} />
      </span>
    </span>
  );
}

function ProviderUpdateToastIconStack({
  providers,
}: {
  providers: ReadonlyArray<ProviderUpdateToastIconProvider>;
}) {
  if (providers.length === 0) {
    return <DownloadIcon aria-hidden="true" className="size-4 text-success" strokeWidth={2.5} />;
  }

  if (providers.length === 1) {
    return <ProviderUpdateToastIcon provider={providers[0]!.driver} />;
  }

  const visibleProviders = providers.slice(0, 3);
  return (
    <span
      aria-hidden="true"
      className="relative isolate inline-flex h-5 min-w-8 shrink-0 items-center justify-start overflow-visible"
    >
      <span className="flex -space-x-1.5">
        {visibleProviders.map((provider, index) => (
          <span
            className="relative inline-flex size-5 items-center justify-center rounded-full border border-popover bg-popover text-muted-foreground shadow-sm/10"
            key={provider.driver}
            style={{ zIndex: visibleProviders.length - index }}
          >
            <ProviderUpdateToastBaseIcon provider={provider.driver} />
          </span>
        ))}
      </span>
      <span className="absolute -right-0.5 -bottom-1 z-10 inline-flex size-3.5 items-center justify-center rounded-full border border-popover bg-popover">
        <DownloadIcon aria-hidden="true" className="size-3 text-success" strokeWidth={2.5} />
      </span>
    </span>
  );
}

const NO_AGENTS: ReadonlySet<ProviderInstanceId> = new Set();

/**
 * The agents this computer's threads use, as they were when its threads loaded
 * and again each day. An agent used for the first time right now is left out:
 * its first answer is no moment to offer an update.
 */
function useAgentsInUse(): ReadonlySet<ProviderInstanceId> {
  const environmentId = usePrimaryEnvironmentId();
  const dayStartMs = useLocalDayStartMs();
  const loaded = useStore(
    (state) =>
      environmentId !== null &&
      state.environmentStateById[environmentId]?.bootstrapComplete === true,
  );
  const [agents, setAgents] = useState(NO_AGENTS);
  useEffect(() => {
    if (!loaded || environmentId === null) return;
    const threads = useStore.getState().environmentStateById[environmentId]?.threadShellById ?? {};
    setAgents(
      new Set(
        Object.values(threads).flatMap((thread) => [
          thread.modelSelection.instanceId,
          ...(thread.participants ?? []).map((agent) => agent.modelSelection.instanceId),
        ]),
      ),
    );
  }, [dayStartMs, environmentId, loaded]);
  return agents;
}

/**
 * The launch prompt: "Updates available" with one-click Update for agents
 * Threadlines can update itself. Clicking Update hands this notice to
 * `ProviderUpdateProgress`, which shows the run there until it finishes.
 */
export function ProviderUpdateLaunchNotification() {
  const navigate = useNavigate();
  const providers = useServerProviders();
  const activePromptRef = useRef<{
    readonly key: string;
    readonly toastId: ProviderUpdateToastId;
  } | null>(null);
  const { dismissed, dismiss } = useDismissedProviderUpdates();
  const agentsInUse = useAgentsInUse();
  // Setup owns the screen while it is pending or open, and an update already
  // running (started anywhere) has its own notice: this prompt waits for both,
  // and leaves a new install's first day alone.
  const heldForSetup = useHoldLaunchPromptsForSetup();
  const updateRunning = useProviderUpdateRunStore(
    (state) => state.run !== null || state.resolvingBlockers.length > 0,
  );
  const today = formatLocalCalendarDay(new Date(useLocalDayStartMs()));
  const isFirstDay = useGettingStarted()?.startedDay === today;
  const held = heldForSetup || updateRunning || isFirstDay || dismissed === null;

  const updateProviders = useMemo(
    () =>
      collectProviderUpdatesToAnnounce(providers, agentsInUse).filter(
        (provider) => dismissed?.has(providerUpdateCandidateKey(provider)) !== true,
      ),
    [agentsInUse, dismissed, providers],
  );
  const notificationKey = useMemo(
    () => providerUpdateNotificationKey(updateProviders),
    [updateProviders],
  );
  const oneClickProviders = useMemo(
    () =>
      updateProviders.filter((provider) => canOneClickUpdateProviderCandidate(provider, providers)),
    [providers, updateProviders],
  );

  const openProviderSettings = useCallback(
    (toastId: ProviderUpdateToastId) => {
      toastManager.close(toastId);
      void navigate({ to: "/settings/providers" });
    },
    [navigate],
  );

  useEffect(() => {
    const activePrompt = activePromptRef.current;
    if (activePrompt && (activePrompt.key !== notificationKey || held)) {
      activePromptRef.current = null;
      toastManager.close(activePrompt.toastId);
      // Put away without dismissing it: it comes back once setup or the
      // update is out of the way, if there is still something to offer.
      if (held) seenProviderUpdateNotificationKeys.delete(activePrompt.key);
    }

    if (notificationKey === null) {
      return;
    }
    if (
      !shouldOpenProviderUpdatePrompt({
        notificationKey,
        isAlreadySeen: seenProviderUpdateNotificationKeys.has(notificationKey),
        hasActiveToast: activePromptRef.current !== null,
        isHeldForSetup: held,
      })
    ) {
      return;
    }

    seenProviderUpdateNotificationKeys.add(notificationKey);

    const view = getProviderUpdatePromptView({ updateProviders, oneClickProviders });

    let toastId!: ProviderUpdateToastId;
    let updateStarted = false;
    const openSettings = () => openProviderSettings(toastId);
    // However the user closes it: the cross, a swipe, or a look at Settings.
    const dismissPrompt = () => {
      if (activePromptRef.current?.toastId !== toastId) return;
      activePromptRef.current = null;
      dismiss(updateProviders.map(providerUpdateCandidateKey));
    };

    const runUpdates = () => {
      if (updateStarted || oneClickProviders.length === 0) {
        return;
      }
      updateStarted = true;
      // From here the notice belongs to the run, not to this prompt.
      activePromptRef.current = null;
      const tracking = trackProviderUpdates(oneClickProviders.map(providerUpdateGroupKey), {
        noticeId: toastId,
      });
      for (const provider of oneClickProviders) {
        ensureLocalApi()
          .server.updateProvider({ provider: provider.driver, instanceId: provider.instanceId })
          .catch((error: unknown) => {
            tracking.reportStartFailure(providerUpdateGroupKey(provider), error);
          });
      }
    };

    toastId = toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: view.title,
        description: view.description,
        timeout: 0,
        actionProps:
          oneClickProviders.length > 0
            ? {
                children: "Update",
                onClick: runUpdates,
              }
            : {
                children: "Settings",
                onClick: openSettings,
              },
        actionVariant: oneClickProviders.length > 0 ? "default" : "outline",
        data: {
          leadingIcon:
            updateProviders.length > 0 ? (
              <ProviderUpdateToastIconStack providers={updateProviders} />
            ) : undefined,
          hideCopyButton: true,
          ...(oneClickProviders.length > 0
            ? {
                secondaryActionProps: {
                  children: "Settings",
                  onClick: openSettings,
                },
                secondaryActionVariant: "outline" as const,
              }
            : {}),
        },
      }),
      onClose: dismissPrompt,
    });
    activePromptRef.current = { key: notificationKey, toastId };
  }, [dismiss, held, notificationKey, oneClickProviders, openProviderSettings, updateProviders]);

  return null;
}

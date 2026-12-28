/**
 * The "Install" control, shared by the Providers settings page and the setup
 * screen.
 *
 * Starting an install is one RPC: the same `server.updateProvider` the Update
 * button calls, with `action: "install"` (`"repair"` to reinstall a CLI that
 * cannot start). Everything after that arrives on the
 * provider snapshot, so both surfaces render progress from
 * `deriveProviderInstallView` and neither has to poll or hold its own copy of
 * the run. While the command is running the button gives way to what it is
 * doing, because a second click would only be refused. Why a run failed is the
 * row's own status line (`providerInstallFailureText`), which has the room.
 *
 * @module ProviderInstallAction
 */
import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@threadlines/contracts";
import { LoaderIcon } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { failureNotice, toastManager, type FailureTitle } from "../ui/toast";
import {
  isProviderInstallInFlight,
  providerInstallProgressText,
  type ProviderInstallView,
} from "./providerInstall";

/**
 * Starts the server's install for one provider and toasts if it could not
 * start. Progress arrives on the snapshot. Exported for the one-click
 * "Install" on a turned-off agent, which turns it on first and starts the
 * install once the server offers it.
 */
export function startProviderInstall(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string | undefined;
  /** A community agent: the version the user confirmed (`community.confirmedRecipeDigest`). */
  readonly recipeDigest?: string | null | undefined;
  /** `reinstall` puts back a CLI that is there but cannot start. Defaults to `install`. */
  readonly kind?: ProviderInstallView["kind"] | undefined;
}): Promise<void> {
  const { instanceId, driverKind, displayName, recipeDigest } = input;
  const reinstall = input.kind === "reinstall";
  const failure: FailureTitle = `Couldn't ${reinstall ? "reinstall" : "install"} ${displayName ?? PROVIDER_DISPLAY_NAMES[driverKind] ?? driverKind}`;
  return ensureLocalApi()
    .server.updateProvider({
      provider: driverKind,
      instanceId,
      action: reinstall ? "repair" : "install",
      ...(recipeDigest ? { recipeDigest } : {}),
    })
    .then(
      () => toastManager.closeFailure(failure),
      (error: unknown) => {
        toastManager.add(failureNotice({ title: failure, error }));
      },
    );
}

function useProviderInstallStart(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string | undefined;
  readonly recipeDigest: string | null | undefined;
  readonly kind: ProviderInstallView["kind"];
}): { readonly isStarting: boolean; readonly start: () => void } {
  const { instanceId, driverKind, displayName, recipeDigest, kind } = input;
  const [isStarting, setIsStarting] = useState(false);

  const start = useCallback(() => {
    if (isStarting) {
      return;
    }
    setIsStarting(true);
    void startProviderInstall({ instanceId, driverKind, displayName, recipeDigest, kind }).finally(
      () => {
        setIsStarting(false);
      },
    );
  }, [displayName, driverKind, instanceId, isStarting, kind, recipeDigest]);

  return { isStarting, start };
}

export function ProviderInstallAction({
  instanceId,
  driverKind,
  displayName,
  recipeDigest,
  view,
  statusClassName,
  buttonVariant,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName?: string | undefined;
  /** A community agent: the version the user confirmed. */
  readonly recipeDigest?: string | null | undefined;
  readonly view: ProviderInstallView;
  readonly statusClassName?: string | undefined;
  readonly buttonVariant?: "default" | "outline" | undefined;
}): ReactNode {
  const { isStarting, start } = useProviderInstallStart({
    instanceId,
    driverKind,
    displayName,
    recipeDigest,
    kind: view.kind,
  });
  const verb = view.kind === "reinstall" ? "Reinstall" : "Install";
  const name = displayName ?? PROVIDER_DISPLAY_NAMES[driverKind] ?? String(driverKind);

  if (isProviderInstallInFlight({ view, isStarting })) {
    return (
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground",
          statusClassName,
        )}
      >
        <LoaderIcon className="size-3 shrink-0 animate-spin" aria-hidden />
        <span className="min-w-0 truncate">{providerInstallProgressText(view)}</span>
      </span>
    );
  }
  const retries = view.status !== "idle" && view.kind === "install";
  return (
    <Button
      size="xs"
      variant={buttonVariant ?? "default"}
      aria-label={retries ? `Retry installing ${name}` : `${verb} ${name}`}
      onClick={start}
    >
      {retries ? "Retry" : verb}
    </Button>
  );
}

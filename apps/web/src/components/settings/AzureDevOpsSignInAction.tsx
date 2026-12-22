import type { EnvironmentId } from "@threadlines/contracts";
import { IDLE_AZURE_DEVOPS_AUTH } from "@threadlines/client-runtime";
import { normalizeAzureDevOpsDeviceVerificationUrl } from "@threadlines/shared/sourceControl";
import { useEffect, useRef, useState } from "react";

import {
  cancelAzureDevOpsSignIn,
  startAzureDevOpsSignIn,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { DeviceCodePanel } from "./DeviceCodePanel";
import { useSignInPageOpener } from "./useSignInPageOpener";

export function AzureDevOpsSignInStatus({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const { azureAuth } = useSourceControlSetup({ environmentId });
  const resolved = azureAuth ?? IDLE_AZURE_DEVOPS_AUTH;
  return resolved.status === "succeeded" && resolved.message ? (
    <span role="status" className="max-w-64 text-xs text-muted-foreground">
      {resolved.message}
    </span>
  ) : null;
}

/** The Azure sign-in button; the full-width code panel while its sign-in runs. */
export function AzureDevOpsSignInAction({
  environmentId,
  buttonLabel,
  align = "end",
  panelClassName,
  onSucceeded,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly buttonLabel?: string | undefined;
  readonly align?: "start" | "end" | undefined;
  readonly panelClassName?: string | undefined;
  readonly onSucceeded?: (() => void) | undefined;
}) {
  const { azureAuth } = useSourceControlSetup({ environmentId });
  const resolved = azureAuth ?? IDLE_AZURE_DEVOPS_AUTH;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedHere = useRef(false);
  const sawRunning = useRef(false);
  const onSucceededRef = useRef(onSucceeded);
  onSucceededRef.current = onSucceeded;

  const running = resolved.status === "running";
  const safeVerificationUrl = normalizeAzureDevOpsDeviceVerificationUrl(resolved.verificationUrl);
  const failureMessage =
    error ?? (resolved.status === "failed" && resolved.message ? resolved.message : null);

  const signInPage = useSignInPageOpener({
    flow: `azure:${environmentId ?? "primary"}`,
    site: "microsoft",
    status: resolved.status,
    userCode: resolved.userCode,
    verificationUrl: safeVerificationUrl,
  });

  useEffect(() => {
    if (!startedHere.current) {
      return;
    }
    if (resolved.status === "running") {
      sawRunning.current = true;
      return;
    }
    if (!sawRunning.current) {
      return;
    }
    if (resolved.status === "succeeded") {
      startedHere.current = false;
      sawRunning.current = false;
      onSucceededRef.current?.();
    } else if (resolved.status === "failed" || resolved.status === "cancelled") {
      startedHere.current = false;
      sawRunning.current = false;
    }
  }, [resolved.status]);

  const start = () => {
    setPending(true);
    setError(null);
    signInPage.openWhenReady();
    startedHere.current = true;
    sawRunning.current = false;
    void startAzureDevOpsSignIn({ environmentId })
      .catch((cause: unknown) => {
        signInPage.forget();
        startedHere.current = false;
        sawRunning.current = false;
        setError(
          cause instanceof Error ? cause.message : "Could not start Microsoft Entra ID sign-in.",
        );
      })
      .finally(() => setPending(false));
  };

  const cancel = () => {
    signInPage.forget();
    startedHere.current = false;
    sawRunning.current = false;
    void cancelAzureDevOpsSignIn({ environmentId }).catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : "Could not cancel sign-in."),
    );
  };

  return (
    <div
      className={
        running
          ? "grid w-full min-w-0 gap-2 text-xs"
          : align === "start"
            ? "flex flex-wrap items-center justify-start gap-2 text-xs"
            : "flex max-w-80 flex-wrap items-center justify-end gap-2 text-xs"
      }
    >
      {running ? (
        <DeviceCodePanel
          site="Microsoft"
          code={resolved.userCode}
          verificationUrl={safeVerificationUrl}
          onCancel={cancel}
          className={panelClassName}
        />
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={pending}
          onClick={start}
          aria-label="Sign in to Azure DevOps with Microsoft Entra ID"
        >
          {pending ? <Spinner /> : null}
          {buttonLabel ?? (resolved.status === "failed" ? "Retry sign-in" : "Sign in")}
        </Button>
      )}
      {failureMessage ? (
        <span role="alert" className="w-full text-warning-foreground">
          {failureMessage}
        </span>
      ) : null}
    </div>
  );
}

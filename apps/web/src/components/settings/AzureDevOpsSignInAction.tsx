import type { EnvironmentId } from "@threadlines/contracts";
import { IDLE_AZURE_DEVOPS_AUTH } from "@threadlines/client-runtime";
import { normalizeAzureDevOpsDeviceVerificationUrl } from "@threadlines/shared/sourceControl";
import { useEffect, useRef, useState } from "react";

import { openExternalUrl } from "../../lib/externalLinks";
import {
  cancelAzureDevOpsSignIn,
  startAzureDevOpsSignIn,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";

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

export function AzureDevOpsSignInAction({
  environmentId,
  buttonLabel,
  align = "end",
  onSucceeded,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly buttonLabel?: string | undefined;
  readonly align?: "start" | "end" | undefined;
  readonly onSucceeded?: (() => void) | undefined;
}) {
  const { azureAuth } = useSourceControlSetup({ environmentId });
  const resolved = azureAuth ?? IDLE_AZURE_DEVOPS_AUTH;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openWhenReady = useRef(false);
  const startedHere = useRef(false);
  const sawRunning = useRef(false);
  const onSucceededRef = useRef(onSucceeded);
  onSucceededRef.current = onSucceeded;

  const running = pending || resolved.status === "running";
  const safeVerificationUrl = normalizeAzureDevOpsDeviceVerificationUrl(resolved.verificationUrl);
  const failureMessage =
    error ?? (resolved.status === "failed" && resolved.message ? resolved.message : null);

  useEffect(() => {
    if (openWhenReady.current && safeVerificationUrl && resolved.userCode) {
      openWhenReady.current = false;
      openExternalUrl(safeVerificationUrl);
    }
  }, [resolved.userCode, safeVerificationUrl]);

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
    openWhenReady.current = true;
    startedHere.current = true;
    sawRunning.current = false;
    void startAzureDevOpsSignIn({ environmentId })
      .catch((cause: unknown) => {
        openWhenReady.current = false;
        startedHere.current = false;
        sawRunning.current = false;
        setError(
          cause instanceof Error ? cause.message : "Could not start Microsoft Entra ID sign-in.",
        );
      })
      .finally(() => setPending(false));
  };

  return (
    <div
      className={
        align === "start"
          ? "flex flex-wrap items-center justify-start gap-2 text-xs"
          : "flex max-w-80 flex-wrap items-center justify-end gap-2 text-xs"
      }
    >
      {running ? (
        <>
          <span role="status" className="text-muted-foreground">
            {resolved.userCode ? (
              <>
                Enter code{" "}
                <code className="select-all font-mono text-foreground">{resolved.userCode}</code>{" "}
                {safeVerificationUrl ? (
                  <>
                    at{" "}
                    <span className="font-mono text-foreground">
                      {safeVerificationUrl.replace(/^https:\/\//u, "")}
                    </span>
                    .
                  </>
                ) : (
                  "at microsoft.com/devicelogin."
                )}
              </>
            ) : (
              "Starting Microsoft Entra ID sign-in…"
            )}
          </span>
          {safeVerificationUrl ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => openExternalUrl(safeVerificationUrl)}
            >
              Open Microsoft
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              openWhenReady.current = false;
              startedHere.current = false;
              sawRunning.current = false;
              void cancelAzureDevOpsSignIn({ environmentId }).catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : "Could not cancel sign-in."),
              );
            }}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          size="xs"
          variant="outline"
          onClick={start}
          aria-label="Sign in to Azure DevOps with Microsoft Entra ID"
        >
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

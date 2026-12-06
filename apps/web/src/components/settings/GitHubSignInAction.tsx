import type { EnvironmentId } from "@threadlines/contracts";
import {
  buildGitHubDeviceVerificationUrl,
  normalizeSourceControlAuthHost,
} from "@threadlines/shared/sourceControl";
import { useEffect, useRef, useState } from "react";

import { openExternalUrl } from "../../lib/externalLinks";
import {
  cancelGitHubSignIn,
  startGitHubSignIn,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";

const DEFAULT_GITHUB_HOST = "github.com";

export function GitHubSignInStatus({
  environmentId,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const { githubAuth } = useSourceControlSetup({ environmentId });
  return githubAuth.status === "succeeded" && githubAuth.message ? (
    <span role="status" className="max-w-64 text-xs text-muted-foreground">
      {githubAuth.message}
    </span>
  ) : null;
}

export function GitHubSignInAction({
  environmentId,
  host,
  buttonLabel,
  onSucceeded,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly host?: string | undefined;
  readonly buttonLabel?: string | undefined;
  readonly onSucceeded?: (() => void) | undefined;
}) {
  const { githubAuth } = useSourceControlSetup({ environmentId });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openWhenReady = useRef(false);
  const startedHere = useRef(false);

  const requestedHost = host?.trim();
  const normalizedHost =
    requestedHost && requestedHost.length > 0
      ? normalizeSourceControlAuthHost(requestedHost)
      : DEFAULT_GITHUB_HOST;
  const hostIsValid = normalizedHost !== null;
  const expectedHost = normalizedHost ?? DEFAULT_GITHUB_HOST;
  const activeHost = githubAuth.host ?? DEFAULT_GITHUB_HOST;
  const matchesHost = hostIsValid && activeHost === expectedHost;
  const runningHere = pending || (githubAuth.status === "running" && matchesHost);
  const runningElsewhere = !pending && githubAuth.status === "running" && !matchesHost;
  const expectedVerificationUrl = hostIsValid
    ? buildGitHubDeviceVerificationUrl(expectedHost)
    : null;
  const canOpen =
    matchesHost &&
    expectedVerificationUrl !== null &&
    githubAuth.verificationUrl === expectedVerificationUrl;
  const hostLabel = expectedHost === DEFAULT_GITHUB_HOST ? "GitHub" : expectedHost;

  useEffect(() => {
    if (openWhenReady.current && canOpen && githubAuth.userCode && expectedVerificationUrl) {
      openWhenReady.current = false;
      openExternalUrl(expectedVerificationUrl);
    }
  }, [canOpen, expectedVerificationUrl, githubAuth.userCode]);

  useEffect(() => {
    if (startedHere.current && matchesHost && githubAuth.status === "succeeded") {
      startedHere.current = false;
      onSucceeded?.();
    } else if (
      startedHere.current &&
      matchesHost &&
      (githubAuth.status === "failed" || githubAuth.status === "cancelled")
    ) {
      startedHere.current = false;
    }
  }, [githubAuth.status, matchesHost, onSucceeded]);

  const start = () => {
    if (!hostIsValid) {
      setError("Enter a valid GitHub hostname before starting browser sign-in.");
      return;
    }
    setPending(true);
    setError(null);
    openWhenReady.current = true;
    startedHere.current = true;
    void startGitHubSignIn({
      environmentId,
      ...(expectedHost !== DEFAULT_GITHUB_HOST ? { host: expectedHost } : {}),
    })
      .catch((cause: unknown) => {
        openWhenReady.current = false;
        startedHere.current = false;
        setError(
          cause instanceof Error ? cause.message : `Could not start sign-in for ${hostLabel}.`,
        );
      })
      .finally(() => setPending(false));
  };

  return (
    <div className="flex max-w-80 flex-wrap items-center justify-end gap-2 text-xs">
      {runningHere ? (
        <>
          <span role="status" className="text-muted-foreground">
            {githubAuth.userCode ? (
              <>
                Enter code{" "}
                <code className="select-all font-mono text-foreground">{githubAuth.userCode}</code>{" "}
                on {hostLabel}.
              </>
            ) : (
              `Starting sign-in for ${hostLabel}…`
            )}
          </span>
          {canOpen && expectedVerificationUrl ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => openExternalUrl(expectedVerificationUrl)}
            >
              Open {hostLabel}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              openWhenReady.current = false;
              startedHere.current = false;
              void cancelGitHubSignIn({
                environmentId,
                ...(expectedHost !== DEFAULT_GITHUB_HOST ? { host: expectedHost } : {}),
              }).catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : "Could not cancel sign-in."),
              );
            }}
          >
            Cancel
          </Button>
        </>
      ) : runningElsewhere ? (
        <span role="status" className="text-muted-foreground">
          Sign-in in progress for <span className="font-mono text-foreground">{activeHost}</span>.
        </span>
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={!hostIsValid}
          onClick={start}
          aria-label={`Sign in to ${hostLabel}`}
        >
          {buttonLabel ??
            (matchesHost && githubAuth.status === "failed" ? "Retry sign-in" : "Sign in")}
        </Button>
      )}
      {error || (matchesHost && githubAuth.status === "failed") ? (
        <span role="alert" className="w-full text-warning-foreground">
          {error ?? githubAuth.message}
        </span>
      ) : null}
    </div>
  );
}

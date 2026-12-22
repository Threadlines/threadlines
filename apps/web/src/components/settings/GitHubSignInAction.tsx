import type { EnvironmentId } from "@threadlines/contracts";
import {
  buildGitHubDeviceVerificationUrl,
  normalizeSourceControlAuthHost,
} from "@threadlines/shared/sourceControl";
import { useEffect, useRef, useState } from "react";

import {
  cancelGitHubSignIn,
  startGitHubSignIn,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { DeviceCodePanel } from "./DeviceCodePanel";
import { useSignInPageOpener } from "./useSignInPageOpener";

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

/**
 * The GitHub sign-in button. While its sign-in runs it becomes the full-width
 * code panel, and GitHub's page opens when the code arrives. A row that keeps
 * its actions on the right gives it a line of its own then.
 */
export function GitHubSignInAction({
  environmentId,
  host,
  buttonLabel,
  align = "end",
  panelClassName,
  onSucceeded,
}: {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly host?: string | undefined;
  readonly buttonLabel?: string | undefined;
  readonly align?: "start" | "end" | undefined;
  readonly panelClassName?: string | undefined;
  readonly onSucceeded?: (() => void) | undefined;
}) {
  const { githubAuth } = useSourceControlSetup({ environmentId });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const running = githubAuth.status === "running";
  const runningHere = running && matchesHost;
  const runningElsewhere = !pending && running && !matchesHost;
  const expectedVerificationUrl = hostIsValid
    ? buildGitHubDeviceVerificationUrl(expectedHost)
    : null;
  const verificationUrl =
    matchesHost && githubAuth.verificationUrl === expectedVerificationUrl
      ? expectedVerificationUrl
      : null;
  const hostLabel = expectedHost === DEFAULT_GITHUB_HOST ? "GitHub" : expectedHost;
  const failure =
    error ?? (matchesHost && githubAuth.status === "failed" ? githubAuth.message : null);

  const signInPage = useSignInPageOpener({
    flow: `github:${environmentId ?? "primary"}`,
    site: expectedHost,
    status: githubAuth.status,
    userCode: githubAuth.userCode,
    verificationUrl,
  });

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

  const hostInput = expectedHost !== DEFAULT_GITHUB_HOST ? { host: expectedHost } : {};

  const start = () => {
    if (!hostIsValid) {
      setError("Enter a valid GitHub hostname before starting browser sign-in.");
      return;
    }
    setPending(true);
    setError(null);
    signInPage.openWhenReady();
    startedHere.current = true;
    void startGitHubSignIn({ environmentId, ...hostInput })
      .catch((cause: unknown) => {
        signInPage.forget();
        startedHere.current = false;
        setError(
          cause instanceof Error ? cause.message : `Could not start sign-in for ${hostLabel}.`,
        );
      })
      .finally(() => setPending(false));
  };

  const cancel = () => {
    signInPage.forget();
    startedHere.current = false;
    void cancelGitHubSignIn({ environmentId, ...hostInput }).catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : "Could not cancel sign-in."),
    );
  };

  return (
    <div
      className={
        runningHere
          ? "grid w-full min-w-0 gap-2 text-xs"
          : align === "start"
            ? "flex flex-wrap items-center justify-start gap-2 text-xs"
            : "flex max-w-80 flex-wrap items-center justify-end gap-2 text-xs"
      }
    >
      {runningHere ? (
        <DeviceCodePanel
          site={hostLabel}
          code={githubAuth.userCode}
          verificationUrl={verificationUrl}
          onCancel={cancel}
          className={panelClassName}
        />
      ) : runningElsewhere ? (
        <span role="status" className="text-muted-foreground">
          Sign-in in progress for <span className="font-mono text-foreground">{activeHost}</span>.
        </span>
      ) : (
        <Button
          size="xs"
          variant="outline"
          disabled={!hostIsValid || pending}
          onClick={start}
          aria-label={`Sign in to ${hostLabel}`}
        >
          {pending ? <Spinner /> : null}
          {buttonLabel ??
            (matchesHost && githubAuth.status === "failed" ? "Retry sign-in" : "Sign in")}
        </Button>
      )}
      {failure ? (
        <span role="alert" className="w-full text-warning-foreground">
          {failure}
        </span>
      ) : null}
    </div>
  );
}

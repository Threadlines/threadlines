/**
 * The two ways an unusable provider reaches the composer notice dock.
 *
 * They arrive from two directions: after a turn already failed on a provider
 * auth error (the thread-error notice) and before a send we can tell in
 * advance will fail (ChatView's send preflight). Both directions have to read
 * the same, so the copy lives here once instead of being restated per surface.
 *
 * Signing in from either notice runs the server-side auth session (see
 * `providerSignIn`), not the thread's terminal, so the row also has to report
 * a run in progress: the flow's own line replaces the detail while it runs.
 *
 * @module providerReadinessNotice
 */
import { Link } from "@tanstack/react-router";
import { SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { ProviderSendPreflightPrompt } from "../ChatView.logic";
import { Button } from "../ui/button";
import type { ComposerNotice } from "./composerNotices";
import {
  isProviderSignInInFlight,
  providerSignInStatusText,
  ProviderSignInButton,
  type ProviderSignInElsewhere,
  type ProviderSignInFlowView,
} from "./providerSignIn";

export const SIGN_IN_INSTRUCTION = "Complete the browser step and come back here.";

export function buildProviderSignInNotice({
  id,
  severity = "error",
  providerLabel,
  instruction = SIGN_IN_INSTRUCTION,
  detailSuffix,
  extraActions,
  signIn,
  onDismiss,
}: {
  id: string;
  severity?: ComposerNotice["severity"];
  providerLabel: string;
  /** What happens once the sign-in lands. */
  instruction?: string;
  detailSuffix?: ReactNode;
  extraActions?: ReactNode;
  /** Live state of this instance's sign-in flow, when the surface has one. */
  signIn?: ProviderSignInFlowView | undefined;
  onDismiss?: (() => void) | undefined;
}): ComposerNotice {
  const flowStatus = signIn ? providerSignInStatusText(signIn) : null;
  const inFlight = signIn !== undefined && isProviderSignInInFlight(signIn);
  const detail: ReactNode = flowStatus ?? (
    <>
      {instruction}
      {detailSuffix ? <> {detailSuffix}</> : null}
    </>
  );

  return {
    id,
    severity,
    lead: inFlight ? `Signing in to ${providerLabel}.` : `${providerLabel} needs sign-in.`,
    detail,
    // "Open Settings" joins "Cancel" then.
    wrapActions: inFlight && signIn.needsHandoff,
    actions: (
      <>
        {signIn ? <ProviderSignInButton view={signIn} /> : null}
        {extraActions}
      </>
    ),
    dismissLabel: `Dismiss ${providerLabel} sign-in notice`,
    ...(onDismiss ? { onDismiss } : {}),
  };
}

/**
 * Same shape for a provider whose CLI is missing (there is nothing to sign in
 * to yet), or that is signed out and can't be signed in from here: the action
 * routes to the place that lists install and sign-in steps. On a computer Settings doesn't show (`elsewhere`), that place is
 * the computer itself, so the row says so instead of linking to the wrong
 * computer's settings.
 */
function buildProviderSettingsNotice({
  id,
  severity = "error",
  providerLabel,
  signedOut,
  elsewhere = null,
  extraActions,
  onDismiss,
}: {
  id: string;
  severity?: ComposerNotice["severity"];
  providerLabel: string;
  /** Installed, so all it needs is a sign-in. */
  signedOut: boolean;
  elsewhere?: ProviderSignInElsewhere | null;
  extraActions?: ReactNode;
  onDismiss?: (() => void) | undefined;
}): ComposerNotice {
  const computer = elsewhere?.computerLabel ?? "the computer this thread runs on";
  return {
    id,
    severity,
    lead: signedOut ? `${providerLabel} is signed out.` : `${providerLabel} isn't installed.`,
    detail: signedOut
      ? `${elsewhere ? `Sign in to it on ${computer}` : "Settings shows how to sign in"}. Then click "I've signed in" to send your held message.`
      : elsewhere
        ? `Install it and sign in on ${computer}.`
        : "Install it and sign in from Settings.",
    actions: (
      <>
        {elsewhere ? null : (
          <Button size="xs" render={<Link to="/settings/providers" />}>
            <SettingsIcon className="size-3" />
            Open Settings
          </Button>
        )}
        {extraActions}
      </>
    ),
    dismissLabel: `Dismiss ${providerLabel} ${signedOut ? "sign-in" : "install"} notice`,
    ...(onDismiss ? { onDismiss } : {}),
  };
}

/**
 * Shown in place of a turn we held back. Nothing is ever hard-blocked: the
 * snapshot behind the verdict can be stale, so "I've signed in" re-checks the
 * provider and, when the fresh snapshot agrees, sends the held message down
 * the ordinary path. A sign-in started from this row runs that same recheck by
 * itself once the server reports success, so the held message releases without
 * a second click.
 */
export function buildProviderSendPreflightNotice({
  prompt,
  recheckFailed,
  isRechecking,
  signIn,
  offerSetup = false,
  onConfirmSignedIn,
  onDismiss,
}: {
  prompt: ProviderSendPreflightPrompt;
  recheckFailed: boolean;
  isRechecking: boolean;
  signIn: ProviderSignInFlowView;
  /** No agent works at all: setup is the better way forward than this one agent. */
  offerSetup?: boolean;
  onConfirmSignedIn: () => void;
  onDismiss: () => void;
}): ComposerNotice {
  // Setup sets up the computer Settings shows, not the thread's elsewhere.
  const setupAction =
    offerSetup && signIn.elsewhere === null ? (
      <Button size="xs" variant="ghost" className="h-6 px-1.5" render={<Link to="/setup" />}>
        Open setup
      </Button>
    ) : null;
  const confirmSignedIn = (
    <Button
      size="xs"
      variant="ghost"
      className="h-6 px-1.5 text-muted-foreground hover:text-foreground"
      disabled={isRechecking}
      onClick={onConfirmSignedIn}
    >
      {isRechecking ? "Checking" : "I've signed in"}
    </Button>
  );

  // A provider that isn't installed has nothing to sign in to yet, and one
  // whose sign-in Threadlines can't run has no flow we can start, so both lead
  // to Settings.
  if (prompt.reason === "notInstalled" || !prompt.canSignIn) {
    const signedOut = prompt.reason === "notAuthenticated";
    const notice = buildProviderSettingsNotice({
      id: "provider-send-preflight",
      severity: "warning",
      providerLabel: prompt.providerLabel,
      signedOut,
      elsewhere: signIn.elsewhere,
      extraActions: (
        <>
          {signedOut ? confirmSignedIn : null}
          {setupAction}
        </>
      ),
      onDismiss,
    });
    return signedOut && recheckFailed ? { ...notice, lead: "Still signed out." } : notice;
  }

  const notice = buildProviderSignInNotice({
    id: "provider-send-preflight",
    severity: "warning",
    providerLabel: prompt.providerLabel,
    instruction: "Sign in and your held message sends by itself.",
    extraActions: (
      <>
        {isProviderSignInInFlight(signIn) ? null : confirmSignedIn}
        {setupAction}
      </>
    ),
    signIn,
    onDismiss,
  });

  if (!recheckFailed || isProviderSignInInFlight(signIn)) {
    return notice;
  }

  return {
    ...notice,
    lead: "Still signed out.",
    detail: providerSignInStatusText(signIn) ?? "The last sign-in did not complete.",
  };
}

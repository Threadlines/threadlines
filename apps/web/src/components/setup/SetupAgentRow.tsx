/**
 * One agent on the start screen, with exactly one next step: install, turn on,
 * sign in, answer its question, or nothing once it is ready. The same rows and
 * actions as the Providers settings page, so an agent reads the same in both.
 *
 * @module SetupAgentRow
 */
import type { ProviderDriverKind } from "@threadlines/contracts";
import {
  BROWSER_SIGN_IN_DRIVERS,
  browserSignInLabel,
} from "@threadlines/shared/providerAuthCommands";
import { Link } from "@tanstack/react-router";
import { CheckIcon, ExternalLinkIcon, LoaderIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { refreshProviderStatus } from "../../environments/providerStatusRefresh";
import { LinkifiedText } from "../../lib/linkifiedText";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  ProviderSignInButton,
  ProviderSignInInlineStatus,
  toProviderSignInFlowView,
} from "../chat/providerSignIn";
import { AgentRow, AgentUpdateTag, type AgentRowTone } from "../settings/AgentRow";
import {
  agentInstallFailure,
  agentStatusLine,
  offAgentAction,
  type AgentStatus,
} from "../settings/agentStatus";
import { ProviderAuthQuestionForm } from "../settings/ProviderAuthQuestionForm";
import { BrowserRedirectField, ProviderDeviceCode } from "../settings/ProviderConnectFlow";
import { ProviderDataSharingSetupChoice } from "../settings/ProviderDataSharing";
import { ProviderInstallAction } from "../settings/ProviderInstallAction";
import { getDriverOption } from "../settings/providerDriverMeta";
import { getProviderVersionLabel } from "../settings/providerStatus";
import { ProviderUpdatePopover } from "../settings/ProviderUpdatePopover";
import { useProviderConnectFlow } from "../settings/useProviderConnectFlow";
import type { ProviderUpdateControls } from "../settings/useProviderUpdateRunner";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import { hasOpenSetupChoice, type SetupAgent } from "./agentSetup.logic";
import type { PendingAgentStep } from "./useSetupAgents";

export interface SetupAgentRowProps {
  readonly agent: SetupAgent;
  readonly updateControls: ProviderUpdateControls;
  /** The one row whose button is the page's main action. */
  readonly isPrimary: boolean;
  readonly pendingStep: PendingAgentStep | null;
  readonly onInstall: (agent: SetupAgent) => void;
  readonly onTurnOn: (agent: SetupAgent) => void;
  /** Reports a sign-in under way, so its row stays on screen until it is over. */
  readonly onSigningIn: (driverKind: ProviderDriverKind, isSigningIn: boolean) => void;
}

function AgentIcon({ agent, className }: { agent: SetupAgent; className?: string }) {
  const Icon = agent.definition.icon;
  return <Icon className={cn("shrink-0 text-foreground", className)} aria-hidden />;
}

function agentRowTone(status: AgentStatus): AgentRowTone {
  if (status.kind === "problem" || agentInstallFailure(status)) return "error";
  if (status.kind === "needsSignIn" || (status.kind === "notInstalled" && status.blocker)) {
    return "warning";
  }
  return "none";
}

/** Whether the row has a button that gets the agent closer to ready. */
export function hasSetupAction(agent: SetupAgent): boolean {
  switch (agent.status.kind) {
    case "off":
    case "needsSignIn":
      return true;
    case "notInstalled":
      return agent.status.install !== null;
    default:
      return false;
  }
}

function OpenInSettingsButton({ agent, label }: { agent: SetupAgent; label: string }) {
  return (
    <Button
      size="xs"
      variant="outline"
      render={<Link to="/settings/providers" search={{ instance: String(agent.row.instanceId) }} />}
    >
      {label}
    </Button>
  );
}

/** For an agent that needs something installed first: looks again once it is. */
function CheckAgainButton({ agent }: { readonly agent: SetupAgent }) {
  const [isChecking, setIsChecking] = useState(false);
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={isChecking}
      aria-label={`Check again for ${agent.definition.label}`}
      onClick={() => {
        setIsChecking(true);
        void refreshProviderStatus({ environmentId: null, instanceId: agent.row.instanceId })
          .catch((error: unknown) => {
            toastManager.add(
              failureNotice({ title: `Couldn't check ${agent.definition.label}`, error }),
            );
          })
          .finally(() => setIsChecking(false));
      }}
    >
      {isChecking ? "Checking…" : "Check again"}
    </Button>
  );
}

function BusyLabel({ children }: { children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <LoaderIcon className="size-3 animate-spin" aria-hidden />
      {children}
    </span>
  );
}

/**
 * A ready agent that still has a question to answer, for one the rows don't
 * cover (a second account).
 */
export function AgentQuestionRow({ entry }: { readonly entry: ProviderInstanceEntry }) {
  const Icon = getDriverOption(entry.driverKind)?.icon;
  return (
    <AgentRow
      data-testid="setup-agent-row"
      icon={Icon ? <Icon className="size-4 shrink-0 text-foreground" aria-hidden /> : null}
      name={entry.displayName}
      status="Ready"
    >
      <div className="pb-3 pl-11.5 pr-3.5">
        <ProviderDataSharingSetupChoice provider={entry.snapshot} />
      </div>
    </AgentRow>
  );
}

/** Sign-in gets its own component because it owns a live sign-in session. */
export function SetupAgentRow(props: SetupAgentRowProps) {
  const { agent, updateControls, isPrimary, pendingStep, onInstall, onTurnOn } = props;
  const { status } = agent;
  if (status.kind === "needsSignIn" && status.canSignIn) {
    return <SetupSignInAgentRow {...props} />;
  }
  const isFree = agent.driverKind === "opencode";
  const installButton = (
    <Button
      size="xs"
      variant={isPrimary ? "default" : "outline"}
      aria-label={isFree ? "Start free with OpenCode" : `Install ${agent.definition.label}`}
      onClick={() => onInstall(agent)}
    >
      {isFree ? "Start free" : "Install"}
    </Button>
  );
  let actions: ReactNode;
  switch (status.kind) {
    case "checking":
      actions = (
        <BusyLabel>
          {pendingStep === "startingInstall" ? "Starting install…" : "Checking…"}
        </BusyLabel>
      );
      break;
    case "off":
      actions = pendingStep ? (
        <BusyLabel>
          {pendingStep === "startingInstall" ? "Starting install…" : "Checking…"}
        </BusyLabel>
      ) : isFree || offAgentAction(status.detection) === "install" ? (
        installButton
      ) : (
        <Button
          size="xs"
          variant={isPrimary ? "default" : "outline"}
          aria-label={`Turn on ${agent.definition.label}`}
          onClick={() => onTurnOn(agent)}
        >
          Turn on
        </Button>
      );
      break;
    case "notInstalled":
      actions = pendingStep ? (
        <BusyLabel>Starting install…</BusyLabel>
      ) : status.blocker ? (
        <CheckAgainButton agent={agent} />
      ) : status.install === null ? (
        // A server from before it said what is missing.
        <OpenInSettingsButton agent={agent} label="Install guide" />
      ) : status.install.status === "idle" ? (
        installButton
      ) : (
        <ProviderInstallAction
          instanceId={agent.row.instanceId}
          driverKind={agent.driverKind}
          displayName={agent.definition.label}
          view={status.install}
          statusClassName="max-w-56"
        />
      );
      break;
    case "installing":
      actions = (
        <ProviderInstallAction
          instanceId={agent.row.instanceId}
          driverKind={agent.driverKind}
          displayName={agent.definition.label}
          view={status.install}
          statusClassName="max-w-56"
        />
      );
      break;
    case "needsSignIn":
      actions = <OpenInSettingsButton agent={agent} label="Sign in" />;
      break;
    case "ready":
      actions = (
        <span className="flex items-center gap-1 text-xs font-medium text-success-foreground">
          <CheckIcon className="size-3.5" aria-hidden />
          Ready
        </span>
      );
      // A provider that trades training data for usage asks once, here.
      if (agent.snapshot && hasOpenSetupChoice(agent.snapshot)) {
        return (
          <SetupAgentRowFrame agent={agent} updateControls={updateControls} actions={actions}>
            <div className="pb-3 pl-11.5 pr-3.5">
              <ProviderDataSharingSetupChoice provider={agent.snapshot} />
            </div>
          </SetupAgentRowFrame>
        );
      }
      break;
    case "problem":
      actions = status.repair ? (
        <ProviderInstallAction
          instanceId={agent.row.instanceId}
          driverKind={agent.driverKind}
          displayName={agent.definition.label}
          view={status.repair}
          statusClassName="max-w-56"
        />
      ) : updateControls.candidate ? (
        <ProviderUpdatePopover
          liveProvider={agent.snapshot}
          displayName={agent.definition.label}
          controls={updateControls}
          trigger={
            <Button size="xs" variant="outline">
              Update
            </Button>
          }
        />
      ) : (
        <OpenInSettingsButton agent={agent} label="Details" />
      );
      break;
  }
  return <SetupAgentRowFrame agent={agent} updateControls={updateControls} actions={actions} />;
}

function SetupSignInAgentRow({
  agent,
  updateControls,
  isPrimary,
  onSigningIn,
}: SetupAgentRowProps) {
  const controller = useProviderConnectFlow({ instanceId: agent.row.instanceId, flow: "login" });
  const { isActive } = controller;
  const { driverKind } = agent;
  useEffect(() => {
    if (!isActive) return;
    onSigningIn(driverKind, true);
    return () => onSigningIn(driverKind, false);
  }, [driverKind, isActive, onSigningIn]);
  // Pi's questions (which provider, then a key or a code) are answered in the row.
  const view = toProviderSignInFlowView({
    instanceId: agent.row.instanceId,
    controller,
    answersQuestions: true,
  });
  const isBrowserFlow = BROWSER_SIGN_IN_DRIVERS.has(String(agent.driverKind));
  const { question, pageRequest } = controller.state;
  return (
    <SetupAgentRowFrame
      agent={agent}
      updateControls={updateControls}
      actions={
        <>
          <ProviderSignInInlineStatus view={view} className="max-w-56" />
          {isBrowserFlow && !controller.isActive ? (
            // API keys and the other sign-in methods are chosen on the Account tab.
            <Link
              to="/settings/providers"
              search={{ instance: String(agent.row.instanceId) }}
              className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
            >
              Other ways
            </Link>
          ) : null}
          <ProviderSignInButton
            view={view}
            label={isBrowserFlow ? browserSignInLabel(String(agent.driverKind)) : "Sign in"}
            ariaLabel={`Sign in to ${agent.definition.label}`}
            variant={isPrimary ? "default" : "outline"}
          />
        </>
      }
    >
      {controller.isActive && (question || pageRequest?.code) ? (
        <div className="grid gap-1.5 pb-3 pl-11.5 pr-3.5">
          {question ? (
            <>
              <p className="text-xs text-foreground">{question.message}</p>
              <ProviderAuthQuestionForm question={question} onAnswer={controller.answerQuestion} />
            </>
          ) : pageRequest ? (
            <ProviderDeviceCode request={pageRequest} />
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            {/* The page opens by itself; this is the way back to it. */}
            {controller.state.signInUrl && !pageRequest?.code ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-6 gap-1 px-2 text-xs"
                onClick={() => {
                  void ensureLocalApi()
                    .shell.openExternal(controller.state.signInUrl!)
                    .catch(() => {});
                }}
              >
                <ExternalLinkIcon className="size-3" aria-hidden />
                Open sign-in page
              </Button>
            ) : null}
            {/* Ends the agent's sign-in too, so nothing keeps waiting after the user leaves. */}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-xs text-muted-foreground"
              onClick={controller.reset}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (isBrowserFlow && controller.isActive && controller.state.signInUrl) ||
        (controller.state.surface === "terminal" && controller.takesPastedAddress) ? (
        <div className="pb-3 pl-11.5 pr-3.5">
          <BrowserRedirectField onSubmit={controller.submitRedirect} />
        </div>
      ) : null}
    </SetupAgentRowFrame>
  );
}

function SetupAgentRowFrame({
  agent,
  updateControls,
  actions,
  children,
}: {
  readonly agent: SetupAgent;
  readonly updateControls: ProviderUpdateControls;
  readonly actions: ReactNode;
  readonly children?: ReactNode;
}) {
  const installed = agent.snapshot?.enabled === true && agent.snapshot.installed;
  return (
    <AgentRow
      data-testid="setup-agent-row"
      data-driver-kind={agent.driverKind}
      data-agent-status={agent.status.kind}
      icon={<AgentIcon agent={agent} className="size-4" />}
      name={agent.definition.label}
      version={installed ? getProviderVersionLabel(agent.snapshot?.version) : null}
      versionExtra={
        agent.status.kind === "ready" && updateControls.candidate ? (
          <ProviderUpdatePopover
            liveProvider={agent.snapshot}
            displayName={agent.definition.label}
            controls={updateControls}
            trigger={
              <AgentUpdateTag version={updateControls.candidate.versionAdvisory.latestVersion} />
            }
          />
        ) : null
      }
      status={
        <LinkifiedText
          text={agentStatusLine({
            status: agent.status,
            needs: agent.definition.needs,
            snapshot: agent.snapshot,
          })}
        />
      }
      // What an agent needs is the one thing to know here, so a phone shows all of it.
      wrapStatus={agent.status.kind !== "problem" || agentInstallFailure(agent.status) !== null}
      tone={agentRowTone(agent.status)}
      actions={actions}
    >
      {children}
    </AgentRow>
  );
}

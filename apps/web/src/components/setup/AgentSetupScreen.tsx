/**
 * The start screen: a new install's first page, and the one "Open setup"
 * returns to. One page, no steps. Until an agent is ready it helps get one
 * ready; from then on it asks what to work on, and sending starts the thread.
 *
 * It takes the whole window instead of sitting on an empty thread: a message
 * written before any agent works could only wait.
 *
 * Everything is live. Install, sign-in and update progress arrive on the
 * provider snapshots the rest of the app already streams, through the same
 * actions the Providers settings page uses.
 *
 * @module AgentSetupScreen
 */
import { scopeProjectRef } from "@threadlines/client-runtime";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type SetupTelemetryEvent,
} from "@threadlines/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { APP_BASE_NAME } from "../../branding";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useNavigateBackWithinApp } from "../../hooks/useNavigateBackWithinApp";
import { scopeGeneralChatsProjectRef } from "../../lib/generalChats";
import { cn } from "../../lib/utils";
import { ensureProjectAtPath } from "../../lib/projectAtPath";
import { normalizeProjectPathForComparison } from "../../lib/projectPaths";
import { waitForProjectInStore } from "../../lib/waitForProject";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import {
  defaultModelSelectionFor,
  fallbackNewThreadInstanceId,
  lastUsedSelection,
} from "../../newThreadDefaults";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";
import { useServerConfig } from "../../rpc/serverState";
import { selectGeneralChatsProjectForEnvironment, useStore } from "../../store";
import { openAddProject } from "../addProject/addProjectStore";
import { ThreadlinesGlyph } from "../Icons";
import { isProviderReady, thisComputerLabel } from "../settings/agentStatus";
import { DATA_SHARING_LABEL } from "../settings/ProviderDataSharing";
import { useProviderUpdateRunner } from "../settings/useProviderUpdateRunner";
import { ThreadlinesFigure } from "../ThreadlinesFigure";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import {
  agentFound,
  agentsToStartWith,
  chooseStartAgent,
  hasOpenSetupChoice,
  joinNames,
  listStartProjects,
} from "./agentSetup.logic";
import { dismissFirstRunSetup } from "./firstRunGate";
import { useFirstRunSetupGate, useSetupEnvironmentId } from "./firstRunGateState";
import { AgentQuestionRow, hasSetupAction, SetupAgentRow } from "./SetupAgentRow";
import { type FirstMessage, StartWork, WITHOUT_PROJECT } from "./StartWork";
import { useSetupAgents } from "./useSetupAgents";

/** How long the page waits for the agents' checks and the folders before it goes on without the rest. */
const CHECKS_WAIT_MS = 5_000;

/** The folders used with Claude Code and Codex. An older server lists none. */
function useRecentAgentFolders(environmentId: EnvironmentId | null, isSupported: boolean) {
  const query = useQuery({
    queryKey: ["recent-agent-folders", environmentId],
    queryFn: () => ensureLocalApi().server.listRecentAgentFolders(),
    enabled: isSupported,
    retry: false,
    staleTime: 60_000,
  });
  return {
    folders: query.data?.folders ?? [],
    isLoading: isSupported && query.isPending,
  };
}

function PageHeading({ title, lede }: { title: string; lede: ReactNode }) {
  return (
    <div className="flex flex-col items-center text-center">
      <h1 className="text-[20px] font-semibold tracking-[-0.015em] text-balance text-foreground">
        {title}
      </h1>
      <p className="mt-1.5 max-w-[34rem] text-[13.5px] text-balance text-muted-foreground">
        {lede}
      </p>
    </div>
  );
}

export function AgentSetupScreen() {
  const navigate = useNavigate();
  const navigateBack = useNavigateBackWithinApp();
  const environmentId = useSetupEnvironmentId();
  const gate = useFirstRunSetupGate(environmentId);
  const isFirstRun = gate === "pending";
  const descriptor = usePrimaryEnvironmentDescriptor();
  const computerName = descriptor?.label ?? thisComputerLabel(descriptor?.platform.os);
  // Until the computer's settings arrive, every agent shows its default, and
  // nothing can be said about which are here.
  const config = useServerConfig();
  const { agents, providers, pending, install, turnOn, turnOffMissing } = useSetupAgents({
    turnOnFound: isFirstRun && config !== null,
  });
  const updateRunner = useProviderUpdateRunner(providers);
  const { handleNewThread, orderedProjects } = useHandleNewThread();

  // ── Agents ────────────────────────────────────────────────────────
  const readyAgents = useMemo(
    () =>
      deriveDisplayProviderInstanceEntries(providers).filter((entry) =>
        isProviderReady(entry.snapshot),
      ),
    [providers],
  );
  const anyAgentReady = readyAgents.length > 0;
  const anyAgentFound = agents.some(agentFound);
  const checkingAgents = agents.filter(
    (agent) => agent.status.kind === "checking" || pending.get(agent.driverKind) === "turningOn",
  );
  const agentsStillChecking = checkingAgents.length > 0;

  // The wait starts when the settings arrive, so a slow connection doesn't use
  // it up before there is anything to check.
  const [checksTimedOut, setChecksTimedOut] = useState(false);
  const isLoaded = config !== null && gate !== "unknown";
  useEffect(() => {
    if (!isLoaded) return;
    const timeout = window.setTimeout(() => setChecksTimedOut(true), CHECKS_WAIT_MS);
    return () => window.clearTimeout(timeout);
  }, [isLoaded]);

  // ── Projects ──────────────────────────────────────────────────────
  const { folders, isLoading: foldersLoading } = useRecentAgentFolders(
    environmentId,
    descriptor?.capabilities.recentAgentFolders === true,
  );
  const awaitsFolders = foldersLoading && !checksTimedOut;
  const [pickedPaths, setPickedPaths] = useState<ReadonlyArray<string>>([]);
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const projects = listStartProjects({
    pickedPaths,
    launchPath: config?.cwd ?? null,
    projects: orderedProjects.filter((project) => project.environmentId === environmentId),
    folders,
    chosenKey: chosenProject,
  });
  const choice =
    chosenProject === WITHOUT_PROJECT || projects.some(({ key }) => key === chosenProject)
      ? chosenProject
      : (projects[0]?.key ?? null);
  if (choice !== null && choice !== chosenProject && isLoaded && !awaitsFolders) {
    // Kept from here on: a project that turns busy moves up the list, and the
    // selection must not move with it.
    setChosenProject(choice);
  }
  const project = projects.find(({ key }) => key === choice) ?? null;

  // ── What the page shows ───────────────────────────────────────────
  // Rows someone has used stay on screen while their agent is checked again.
  const [hasActed, setHasActed] = useState(false);
  const isLooking =
    !isLoaded ||
    (anyAgentReady ? awaitsFolders : agentsStillChecking && !checksTimedOut && !hasActed);
  const phase = isLooking ? "looking" : anyAgentReady ? "work" : "agents";
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [signingIn, setSigningIn] = useState<ReadonlySet<ProviderDriverKind>>(new Set());
  const reportSigningIn = useCallback((driverKind: ProviderDriverKind, isSigningIn: boolean) => {
    setSigningIn((current) => {
      const next = new Set(current);
      if (isSigningIn) next.add(driverKind);
      else next.delete(driverKind);
      return next;
    });
    setHasActed(true);
  }, []);
  const startingAgents = phase === "agents" ? agentsToStartWith(agents) : [];
  const listedAgents = showAllAgents
    ? agents
    : [
        ...startingAgents,
        // Whatever is under way or has a question to answer, beside the work too.
        ...agents.filter(
          (agent) =>
            !startingAgents.includes(agent) &&
            (signingIn.has(agent.driverKind) ||
              pending.get(agent.driverKind) === "startingInstall" ||
              agent.status.kind === "installing" ||
              (agent.status.kind === "ready" && hasOpenSetupChoice(agent.snapshot))),
        ),
      ];
  // A second account's question has no row above.
  const otherQuestions = readyAgents.filter(
    (entry) =>
      hasOpenSetupChoice(entry.snapshot) &&
      !listedAgents.some((listed) => listed.row.instanceId === entry.instanceId),
  );
  const primaryAgent =
    phase === "agents" &&
    signingIn.size + pending.size === 0 &&
    !agents.some(({ status }) => status.kind === "installing")
      ? (listedAgents.find((agent) => agent.status.kind === "needsSignIn") ??
        listedAgents.find(hasSetupAction))
      : undefined;

  // ── Telemetry ─────────────────────────────────────────────────────
  const canRecord = descriptor?.capabilities.setupTelemetry === true;
  const record = useCallback(
    (event: SetupTelemetryEvent) => {
      if (!canRecord) return;
      void readLocalApi()
        ?.server.recordSetupEvent(event)
        .catch(() => {});
    },
    [canRecord],
  );
  const step = phase === "work" ? "folder" : "agents";
  const stepsShown = useRef(new Set<typeof step>());
  const anyProjectFound = projects.length > 0;
  useEffect(() => {
    if (!canRecord || phase === "looking" || stepsShown.current.has(step)) return;
    stepsShown.current.add(step);
    record({
      kind: "step_shown",
      step,
      isFirstRun,
      anyAgentFound,
      anyAgentReady,
      agentsStillChecking,
      ...(step === "folder" ? { anyProjectFound } : {}),
    });
  }, [
    agentsStillChecking,
    anyAgentFound,
    anyAgentReady,
    anyProjectFound,
    canRecord,
    isFirstRun,
    phase,
    record,
    step,
  ]);

  // ── The first message ─────────────────────────────────────────────
  // Kept up here: the box goes away if the last ready agent signs out, and the
  // words in it must not.
  const [prompt, setPrompt] = useState("");
  const [pickedAgent, setPickedAgent] = useState<ProviderInstanceId | null>(null);
  const [starting, setStarting] = useState<FirstMessage | null>(null);
  const savedSelection = config?.settings.newThreadModelSelection ?? null;
  const lastSelection = lastUsedSelection();
  const agent = chooseStartAgent({
    ready: readyAgents,
    picked: pickedAgent,
    guesses: [
      savedSelection?.instanceId,
      lastSelection?.instanceId,
      project?.history
        ? defaultInstanceIdForDriver(ProviderDriverKind.make(project.history.agent))
        : null,
      fallbackNewThreadInstanceId(providers),
    ],
  });
  const generalChatsProject = useStore((state) =>
    selectGeneralChatsProjectForEnvironment(state, environmentId),
  );

  const start = async (message: FirstMessage) => {
    if (starting !== null || environmentId === null || config === null || agent === null) return;
    setStarting(message);
    try {
      const projectRef = project
        ? await ensureProjectAtPath(environmentId, project.path)
        : generalChatsProject
          ? scopeProjectRef(environmentId, generalChatsProject.id)
          : scopeGeneralChatsProjectRef(environmentId);
      if (projectRef === null) return;
      if (isFirstRun) turnOffMissing();
      record({
        kind: "finished",
        isFirstRun,
        destination: project ? "folder" : "general_chat",
        connectSkipped: !stepsShown.current.has("agents"),
        firstMessage: message.kind,
        ...(message.kind === "suggestion" ? { suggestion: message.id } : {}),
        ...(project ? { projectFrom: project.from } : {}),
      });
      // First, or the empty chat would be sent straight back here.
      dismissFirstRunSetup(environmentId);
      await handleNewThread(projectRef, {
        replace: true,
        modelSelection:
          [savedSelection, lastSelection].find(
            (selection) => selection?.instanceId === agent.instanceId,
          ) ?? defaultModelSelectionFor(config, agent.instanceId),
        ...(message.kind === "none"
          ? {}
          : { initialPrompt: message.text, sendInitialPrompt: true }),
        ...(project ? {} : { branch: null, worktreePath: null, envMode: "local" }),
      });
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: project ? "Couldn't start the thread" : "Couldn't start the chat",
          error,
        }),
      );
    } finally {
      setStarting(null);
    }
  };

  const choosePath = (path: string) => {
    setPickedPaths((paths) => [path, ...paths.filter((other) => other !== path)]);
    setChosenProject(normalizeProjectPathForComparison(path));
  };

  const openAddProjectDialog = (event: MouseEvent<HTMLElement>, step: "browse" | "create") => {
    openAddProject({
      ...(step === "create" ? { initialStep: "create" } : { initialPath: "~/" }),
      selection: {
        ...(environmentId ? { environmentId } : {}),
        onProjectSelected: (selected) => {
          if (selected.environmentId !== environmentId) return;
          void waitForProjectInStore(selected, { timeoutMs: 10_000 }).then((added) => {
            if (added) choosePath(added.cwd);
          });
        },
      },
      returnFocus: event.currentTarget,
    });
  };

  const openFolder = (event: MouseEvent<HTMLElement>) => {
    const localApi = window.desktopBridge ? readLocalApi() : undefined;
    if (!localApi) {
      openAddProjectDialog(event, "browse");
      return;
    }
    void localApi.dialogs.pickFolder().then(
      (path) => {
        if (path) choosePath(path);
      },
      (error: unknown) => {
        toastManager.add(failureNotice({ title: "Couldn't open the folder picker", error }));
      },
    );
  };

  const leave = () => {
    if (!isFirstRun) {
      navigateBack();
      return;
    }
    record({ kind: "dismissed", step });
    dismissFirstRunSetup(environmentId);
    void navigate({ to: "/", replace: true });
  };

  const toggleAgents = {
    "aria-expanded": showAllAgents,
    onClick: () => setShowAllAgents((open) => !open),
    children: !showAllAgents
      ? "See all agents"
      : startingAgents.length > 0
        ? "Show fewer agents"
        : "Hide agents",
  };

  let title: string;
  let lede: ReactNode;
  if (phase === "looking") {
    title = "Checking your setup";
    lede = `Looking for coding agents and projects on ${computerName}.`;
  } else if (phase === "agents") {
    const foundNames = agents.filter(agentFound).map(({ definition }) => definition.label);
    if (foundNames.length === 0) {
      title = "Add an agent to start";
      lede = `Threadlines runs coding agents on ${computerName}. Start free, or install one you already use.`;
    } else {
      title = agents.some(({ status }) => status.kind === "needsSignIn")
        ? "Sign in to start"
        : "Get an agent ready";
      lede =
        foundNames.length === 1
          ? `${foundNames[0]} is on ${computerName}.`
          : `${joinNames(foundNames)} are on ${computerName}. One is enough.`;
    }
  } else {
    const signedOut = agents
      .filter(({ status }) => status.kind === "needsSignIn")
      .map(({ definition }) => definition.label);
    title =
      choice === null
        ? "Open a project to start"
        : isFirstRun
          ? "What should we work on first?"
          : "What should we work on?";
    lede = (
      <>
        {joinNames(readyAgents.map((entry) => entry.displayName))}{" "}
        {readyAgents.length === 1 ? "is" : "are"} ready.{" "}
        {choice === null
          ? "Choose a folder with code you know. "
          : signedOut.length > 0
            ? `${joinNames(signedOut)} ${signedOut.length === 1 ? "isn't" : "aren't"} signed in. `
            : null}
        <button
          type="button"
          className="cursor-pointer rounded-xs text-foreground focus-ring hover:text-primary-readable"
          {...toggleAgents}
        />
      </>
    );
  }

  return (
    <div
      className="flex h-[calc(100dvh-var(--safe-area-top))] min-h-0 flex-col bg-background text-foreground"
      data-testid="agent-setup"
      data-phase={phase}
    >
      <header className="drag-region relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-3 border-b border-border/60 pr-[var(--workspace-controls-right)] pl-[var(--workspace-controls-left)]">
        <span className="flex items-center gap-1.5 text-sm font-semibold tracking-tight">
          <ThreadlinesGlyph aria-hidden="true" className="h-3 w-auto shrink-0" />
          {APP_BASE_NAME}
        </span>
        <span className="flex-1" />
        <Button
          size="xs"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          data-testid="setup-later"
          onClick={leave}
        >
          {isFirstRun ? "Set up later" : "Close"}
        </Button>
      </header>
      <main className="window-gutters min-h-0 flex-1 overflow-y-auto pt-10 pb-10 [--side-gutter:--spacing(5)] sm:pt-12 sm:[--side-gutter:--spacing(10)]">
        <div className="mx-auto w-full max-w-[42rem]">
          {/* On a phone the projects and the message box need its room. */}
          <div className={cn("flex flex-col items-center", phase === "work" && "max-sm:hidden")}>
            <ThreadlinesFigure compact />
          </div>
          <PageHeading title={title} lede={lede} />
          {phase === "looking" ? null : (
            <>
              {/* One place in both phases, so a sign-in under way keeps its row. */}
              {listedAgents.length + otherQuestions.length > 0 ? (
                <div className="mt-6" data-testid="setup-agents">
                  {listedAgents.map((listed) => (
                    <SetupAgentRow
                      key={listed.driverKind}
                      agent={listed}
                      updateControls={updateRunner.controlsFor(listed.snapshot)}
                      isPrimary={listed === primaryAgent}
                      pendingStep={pending.get(listed.driverKind) ?? null}
                      onInstall={(target) => {
                        setHasActed(true);
                        install(target);
                      }}
                      onTurnOn={(target) => {
                        setHasActed(true);
                        turnOn(target);
                      }}
                      onSigningIn={reportSigningIn}
                    />
                  ))}
                  {otherQuestions.map((entry) => (
                    <AgentQuestionRow key={entry.instanceId} entry={entry} />
                  ))}
                </div>
              ) : null}
              {phase === "agents" && checkingAgents.length > 0 ? (
                <p className="mt-3 text-center text-xs text-muted-foreground">
                  Still checking{" "}
                  {joinNames(checkingAgents.map(({ definition }) => definition.label))}.
                </p>
              ) : null}
              <div className="mt-2 flex flex-wrap items-center justify-center gap-x-2 empty:hidden">
                {phase === "agents" ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    {...toggleAgents}
                  />
                ) : null}
                {showAllAgents ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    render={<Link to="/settings/providers" search={{ section: "community" }} />}
                  >
                    Browse community agents
                  </Button>
                ) : null}
              </div>
            </>
          )}
          {phase === "work" && agent ? (
            <StartWork
              projects={projects}
              choice={choice}
              onChoose={setChosenProject}
              onOpenFolder={openFolder}
              onNewProject={(event) => openAddProjectDialog(event, "create")}
              agents={readyAgents}
              agent={agent}
              onChooseAgent={setPickedAgent}
              blockedReason={
                hasOpenSetupChoice(agent.snapshot)
                  ? `First confirm "${DATA_SHARING_LABEL}" above.`
                  : null
              }
              prompt={prompt}
              onPromptChange={setPrompt}
              starting={starting}
              onStart={(message) => void start(message)}
            />
          ) : null}
        </div>
      </main>
    </div>
  );
}

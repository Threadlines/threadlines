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
  type ModelSelection,
  ProviderDriverKind,
  type RuntimeMode,
  type SetupTelemetryEvent,
} from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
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
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useNavigateBackWithinApp } from "../../hooks/useNavigateBackWithinApp";
import { scopeGeneralChatsProjectRef } from "../../lib/generalChats";
import { ensureProjectAtPath } from "../../lib/projectAtPath";
import { normalizeProjectPathForComparison } from "../../lib/projectPaths";
import { waitForProjectInStore } from "../../lib/waitForProject";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import {
  defaultModelSelectionFor,
  fallbackNewThreadInstanceId,
  lastUsedSelection,
  offeredModelSelection,
} from "../../newThreadDefaults";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";
import { getServerConfig, useServerConfig } from "../../rpc/serverState";
import { selectGeneralChatsProjectForEnvironment, useStore } from "../../store";
import { openAddProject } from "../addProject/addProjectStore";
import { HeaderEdgeFade } from "../HeaderEdgeFade";
import { ThreadlinesGlyph } from "../Icons";
import { isProviderReady, thisComputerLabel } from "../settings/agentStatus";
import { DATA_SHARING_LABEL } from "../settings/ProviderDataSharing";
import { useProviderUpdateRunner } from "../settings/useProviderUpdateRunner";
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
import { AgentThreads } from "./AgentThreads";
import { dismissFirstRunSetup } from "./firstRunGate";
import { useFirstRunSetupGate, useSetupEnvironmentId } from "./firstRunGateState";
import { forgetPickedFolders, readPickedFolders, savePickedFolders } from "./pickedFolders";
import { AgentQuestionRow, hasSetupAction, SetupAgentRow } from "./SetupAgentRow";
import { type FirstMessage, StartWork, WITHOUT_PROJECT } from "./StartWork";
import { useSetupAgents } from "./useSetupAgents";

/** The first message's own place among the drafts: no thread has it until it is sent. */
const FIRST_MESSAGE_DRAFT_ID = DraftId.make("setup-first-message");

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
    <div className="mx-auto flex max-w-[27rem] flex-col items-center text-center">
      <h1 className="text-[22px] leading-tight font-semibold tracking-[-0.02em] text-balance text-foreground sm:text-[27px]">
        {title}
      </h1>
      <p className="mt-2 max-w-full text-[13.5px] text-balance wrap-anywhere text-muted-foreground">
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
  const readyDrivers = new Set(readyAgents.map(({ driverKind }) => driverKind));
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
  // Picked before the app was closed, on this same first run.
  const remembered = useMemo(() => readPickedFolders(environmentId), [environmentId]);
  const [pickedNow, setPickedNow] = useState<ReadonlyArray<string> | null>(null);
  const pickedPaths = pickedNow ?? remembered?.paths ?? [];
  const [chosenNow, setChosenNow] = useState<string | null>(null);
  const chosenProject = chosenNow ?? remembered?.choice ?? null;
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
    setChosenNow(choice);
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
  // Kept with the other drafts: the box goes away if the last ready agent signs
  // out, or the app is closed, and the words in it must not.
  const prompt = useComposerDraftStore(
    (state) => state.getComposerDraft(FIRST_MESSAGE_DRAFT_ID)?.prompt ?? "",
  );
  const setPrompt = useComposerDraftStore((state) => state.setPrompt);
  const clearComposerContent = useComposerDraftStore((state) => state.clearComposerContent);
  const [pickedSelection, setPickedSelection] = useState<ModelSelection | null>(null);
  const [pickedRuntimeMode, setPickedRuntimeMode] = useState<RuntimeMode | null>(null);
  const [starting, setStarting] = useState<FirstMessage | null>(null);
  const savedSelection = config?.settings.newThreadModelSelection ?? null;
  const lastSelection = lastUsedSelection();
  const agent = chooseStartAgent({
    ready: readyAgents,
    picked: pickedSelection?.instanceId ?? null,
    guesses: [
      savedSelection?.instanceId,
      lastSelection?.instanceId,
      project?.history
        ? defaultInstanceIdForDriver(ProviderDriverKind.make(project.history.agent))
        : null,
      fallbackNewThreadInstanceId(providers),
    ],
  });
  const chosenSelection = [pickedSelection, savedSelection, lastSelection].find(
    (selection) => selection?.instanceId === agent?.instanceId,
  );
  const modelSelection =
    config === null || agent === null
      ? null
      : chosenSelection
        ? offeredModelSelection(config, chosenSelection)
        : defaultModelSelectionFor(config, agent.instanceId);
  // Remembered for the next thread too, as a pick in the chat is. Switching to
  // another agent starts this thread with the reasoning last used there. Another
  // model of the agent shown keeps the reasoning shown.
  const pickModelSelection = (selection: ModelSelection) => {
    useComposerDraftStore.getState().setStickyModelSelection(selection);
    setPickedSelection(
      selection.instanceId === modelSelection?.instanceId
        ? selection
        : createModelSelection(selection.instanceId, selection.model, lastUsedSelection()?.options),
    );
  };
  const runtimeMode = pickedRuntimeMode ?? config?.settings.newThreadRuntimeMode;
  const generalChatsProject = useStore((state) =>
    selectGeneralChatsProjectForEnvironment(state, environmentId),
  );

  const start = async (message: FirstMessage) => {
    if (starting !== null || environmentId === null || agent === null || modelSelection === null) {
      return;
    }
    setStarting(message);
    try {
      const projectRef = project
        ? await ensureProjectAtPath(environmentId, project.path)
        : generalChatsProject
          ? scopeProjectRef(environmentId, generalChatsProject.id)
          : scopeGeneralChatsProjectRef(environmentId);
      if (projectRef === null) return;
      // Making the project takes a moment, and the agent can turn out to have a
      // question by then. The page asks it, and the words stay in the box.
      const latest = getServerConfig()?.providers.find(
        ({ instanceId }) => instanceId === agent.instanceId,
      );
      if (hasOpenSetupChoice(latest)) return;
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
      forgetPickedFolders();
      await handleNewThread(projectRef, {
        replace: true,
        modelSelection,
        // A message runs at the level shown when it was sent, even if the
        // computer's default changes meanwhile. An empty thread shows its own.
        ...(runtimeMode && (pickedRuntimeMode || message.kind !== "none") ? { runtimeMode } : {}),
        ...(message.kind === "none"
          ? {}
          : { initialPrompt: message.text, sendInitialPrompt: true }),
        ...(project ? {} : { branch: null, worktreePath: null, envMode: "local" }),
      });
      // The thread has the words now.
      clearComposerContent(FIRST_MESSAGE_DRAFT_ID);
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

  const chooseProject = (key: string, paths = pickedPaths) => {
    setPickedNow(paths);
    setChosenNow(key);
    if (isFirstRun && environmentId !== null) {
      savePickedFolders({ environmentId, paths, choice: key });
    }
  };
  const choosePath = (path: string) =>
    chooseProject(normalizeProjectPathForComparison(path), [
      path,
      ...pickedPaths.filter((other) => other !== path),
    ]);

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
    forgetPickedFolders();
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
  // Kept whole, or a name like "SAM-PC" breaks at its hyphen.
  const onComputer = (
    <>
      on <span className="inline-block max-w-full">{computerName}.</span>
    </>
  );
  if (phase === "looking") {
    title = "Checking your setup";
    lede = <>Looking for coding agents and projects {onComputer}</>;
  } else if (phase === "agents") {
    const foundNames = agents.filter(agentFound).map(({ definition }) => definition.label);
    if (foundNames.length === 0) {
      title = "Add an agent to start";
      lede = (
        <>Threadlines runs coding agents {onComputer} Start free, or install one you already use.</>
      );
    } else {
      title = agents.some(({ status }) => status.kind === "needsSignIn")
        ? "Sign in to start"
        : "Get an agent ready";
      lede =
        foundNames.length === 1 ? (
          <>
            {foundNames[0]} is {onComputer}
          </>
        ) : (
          <>
            {joinNames(foundNames)} are {onComputer} One is enough.
          </>
        );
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
        {readyAgents.length > 3
          ? `${readyAgents.length} agents`
          : joinNames(readyAgents.map((entry) => entry.displayName))}{" "}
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
      <header className="drag-region relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-3 pr-[var(--workspace-controls-right)] pl-[var(--workspace-controls-left)]">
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
        <HeaderEdgeFade at="below" />
      </header>
      <main className="window-gutters @container min-h-0 flex-1 overflow-y-auto pt-5 pb-10 [--side-gutter:--spacing(5)] sm:pt-[clamp(1.25rem,15vh-3.5rem,7rem)] sm:[--side-gutter:--spacing(10)]">
        {/* Where there is room, the agents stand beside the heading and their
            threads run under it; otherwise they sit above it. */}
        <div className="relative @min-[55rem]:pt-6 @min-[55rem]:pb-19">
          <AgentThreads
            agents={agents}
            ready={readyDrivers}
            offersAll={phase === "agents" && !anyAgentFound}
          />
          <PageHeading title={title} lede={lede} />
        </div>
        <div className="mx-auto w-full max-w-[42rem]">
          {phase === "looking" ? null : (
            <>
              {/* One place in both phases, so a sign-in under way keeps its row. */}
              {listedAgents.length + otherQuestions.length > 0 ? (
                // The threads' node sits on the list's top edge.
                <div className="mt-6 @min-[55rem]:-mt-1" data-testid="setup-agents">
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
          {phase === "work" && agent && modelSelection && runtimeMode ? (
            <StartWork
              environmentId={environmentId}
              projects={projects}
              choice={choice}
              onChoose={(key) => chooseProject(key)}
              onOpenFolder={openFolder}
              onNewProject={(event) => openAddProjectDialog(event, "create")}
              run={{
                agents: readyAgents,
                agent,
                modelSelection,
                onModelSelectionChange: pickModelSelection,
                runtimeMode,
                onRuntimeModeChange: setPickedRuntimeMode,
              }}
              blockedReason={
                hasOpenSetupChoice(agent.snapshot)
                  ? `First confirm "${DATA_SHARING_LABEL}" above.`
                  : null
              }
              prompt={prompt}
              onPromptChange={(text) => setPrompt(FIRST_MESSAGE_DRAFT_ID, text)}
              starting={starting}
              onStart={(message) => void start(message)}
            />
          ) : null}
        </div>
      </main>
    </div>
  );
}

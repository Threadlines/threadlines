import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import {
  DEFAULT_NEW_THREAD_RUNTIME_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ModelSelection,
  type RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadEnvMode,
  type ThreadId,
} from "@threadlines/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@threadlines/contracts/settings";
import { useParams, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  composerDraftHasUserContent,
  type DraftId,
  type DraftThreadEnvMode,
  type DraftThreadState,
  isKnownMissingCheckout,
  useComposerDraftStore,
} from "../composerDraftStore";
import { preserveRightPanelSearchParamsForDraftNavigation } from "../diffRouteSearch";
import { resolveNewThreadPlacement, type ThreadContextLike } from "../lib/chatThreadActions";
import { newDraftId, newThreadId } from "../lib/utils";
import { requestNewThreadComposerFocus } from "../newThreadComposerFocus";
import { requestNewThreadSend } from "../newThreadSend";
import {
  applyNewThreadDefaultsToDraft,
  placeDraftFromSettings,
  readComputerConfig,
} from "../newThreadDefaults";
import { sortScopedProjectsByActivity } from "../components/Sidebar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  type AppState,
  selectEnvironmentState,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  selectThreadByRef,
  selectWorkspaceProjectsAcrossEnvironments,
  useStore,
} from "../store";
import type { Project } from "../types";
import { pinnedProjectsFirst } from "../projectPickerOrder";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { useSettings } from "./useSettings";

function useNewThreadState() {
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const router = useRouter();
  const getCurrentRouteTarget = useCallback(() => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteTarget(currentRouteParams);
  }, [router]);

  return useCallback(
    (
      projectRef: ScopedProjectRef,
      options?: {
        /** Where the thread starts. Leave `branch`, `worktreePath` and
         *  `envMode` all out and it starts where the computer's "Start in"
         *  setting says (`resolveNewThreadPlacement`); pass any to pin it. */
        branch?: string | null;
        worktreePath?: string | null;
        envMode?: DraftThreadEnvMode;
        /** False starts from the setting alone. By default a thread started
         *  from one in the same project can continue in its checkout. */
        continueActiveCheckout?: boolean;
        replace?: boolean;
        /** False leaves the keyboard where it is, for a draft the app opens
         *  by itself (the launch landing). By default the new thread's
         *  composer takes focus: whoever asked for it is about to type. */
        focusComposer?: boolean;
        /** Words the draft opens with, for surfaces that hand work over. Only
         *  ever written into a draft with nothing of the user's in it. A
         *  trailing space is kept, for a sentence the user finishes. */
        initialPrompt?: string;
        /** The parts of `initialPrompt` somebody else wrote: an issue's text,
         *  a review comment. See `ComposerThreadDraftState.pastedTexts`. */
        initialPromptPastes?: ReadonlyArray<string>;
        /** Sends `initialPrompt` once the thread is on screen, for a surface
         *  with its own Send button. Always in a fresh draft: a reused one can
         *  still be getting contents back that nobody meant to send. */
        sendInitialPrompt?: boolean;
        /** The agent and model somebody chose for this thread, in place of the
         *  ones new threads start with. */
        modelSelection?: ModelSelection;
        /** The access level somebody chose for this thread, in place of the one
         *  new threads start with. */
        runtimeMode?: RuntimeMode;
        /** The thread the draft must become, for a caller that already named it
         *  to the server (the checkout dialog starts the worktree's setup script
         *  under it). Always mints a fresh draft, since a reused one has its own. */
        threadId?: ThreadId;
        /** False sets the draft up without opening its route, for a surface
         *  that shows the draft itself (Home's composer). */
        navigate?: boolean;
      },
    ): Promise<void> => {
      const {
        adoptDraftSessionForLogicalProjectKey,
        getComposerDraft,
        getDraftSessionByLogicalProjectKey,
        getDraftSession,
        getDraftThread,
        setLogicalProjectDraftThreadId,
        setPrompt,
      } = useComposerDraftStore.getState();
      const initialPrompt = options?.initialPrompt?.trimStart() ?? "";
      const writeInitialPrompt = (draftId: DraftId) => {
        if (initialPrompt.trim().length > 0) {
          setPrompt(draftId, initialPrompt, options?.initialPromptPastes);
        }
      };
      const focusComposer = (draftId: DraftId) => {
        if (options?.focusComposer !== false) {
          requestNewThreadComposerFocus(draftId);
        }
      };
      const setUpDraft = async (draftId: DraftId) => {
        if (options?.runtimeMode) {
          const { setDraftThreadContext, setRuntimeMode } = useComposerDraftStore.getState();
          setRuntimeMode(draftId, options.runtimeMode);
          setDraftThreadContext(draftId, { runtimeMode: options.runtimeMode });
        }
        await applyNewThreadDefaultsToDraft(draftId, projectRef.environmentId, {
          keepRuntimeMode: options?.runtimeMode !== undefined,
        });
        if (options?.modelSelection) {
          const { applyNewThreadDefaults, getDraftSession, setModelSelection } =
            useComposerDraftStore.getState();
          // Written whole first, as the default is: set alone, a pick without
          // reasoning would keep the reasoning of the default it replaces.
          applyNewThreadDefaults(
            draftId,
            {
              modelSelection: options.modelSelection,
              room: getDraftSession(draftId)?.room ?? null,
            },
            { keepRuntimeMode: true, keepInteractionMode: true },
          );
          setModelSelection(draftId, options.modelSelection);
        }
        if (sendsPrompt) requestNewThreadSend(draftId, initialPrompt);
      };
      const currentRouteTarget = getCurrentRouteTarget();
      // Read projects at call time: a project created moments ago reaches the
      // store before this callback is recreated, and a stale list here means
      // the draft is keyed to a placeholder identity.
      const projects = selectProjectsAcrossEnvironments(useStore.getState());
      const project = projects.find(
        (candidate) =>
          candidate.id === projectRef.projectId &&
          candidate.environmentId === projectRef.environmentId,
      );
      const logicalProjectKey = project
        ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
        : scopedProjectKey(projectRef);
      const hasBranchOption = options?.branch !== undefined;
      const hasWorktreePathOption = options?.worktreePath !== undefined;
      const hasEnvModeOption = options?.envMode !== undefined;
      const sendsPrompt = options?.sendInitialPrompt === true && initialPrompt.trim().length > 0;
      const requiredThreadId = options?.threadId ?? (sendsPrompt ? newThreadId() : null);
      const storedDraftThread = requiredThreadId
        ? null
        : (getDraftSessionByLogicalProjectKey(logicalProjectKey) ??
          adoptDraftSessionForLogicalProjectKey(projectRef, logicalProjectKey));
      // New-thread surfaces (button, hotkeys, "/" landing, palette) only ever
      // reuse a draft the user has NOT invested in. A draft with typed text or
      // attachments is work in progress: it stays alive where it is (reachable
      // from the sidebar draft rows) and this request mints a fresh draft
      // instead — the remap in the store preserves invested drafts rather than
      // deleting them.
      const emptyStoredDraftThread =
        storedDraftThread &&
        !composerDraftHasUserContent(getComposerDraft(storedDraftThread.draftId))
          ? storedDraftThread
          : null;
      const latestActiveDraftThread: DraftThreadState | null = currentRouteTarget
        ? currentRouteTarget.kind === "server"
          ? getDraftThread(currentRouteTarget.threadRef)
          : getDraftSession(currentRouteTarget.draftId)
        : null;
      // A caller that names where the thread starts is taken at its word.
      // Every other new thread starts where its computer's "Start in" says,
      // read here so no surface can leave the setting out.
      const isPlacementPinned = hasBranchOption || hasWorktreePathOption || hasEnvModeOption;
      const computerSettings = readComputerConfig(projectRef.environmentId)?.settings ?? null;
      const defaultRuntimeMode =
        computerSettings?.newThreadRuntimeMode ?? DEFAULT_NEW_THREAD_RUNTIME_MODE;
      const defaultInteractionMode =
        computerSettings?.newThreadInteractionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE;
      const activeThread =
        currentRouteTarget?.kind === "server"
          ? selectThreadByRef(useStore.getState(), currentRouteTarget.threadRef)
          : undefined;
      const placementFor = (startIn: ThreadEnvMode) =>
        resolveNewThreadPlacement({
          projectRef,
          startIn,
          isGeneralChat: project?.kind === "general-chat",
          continueActiveCheckout: options?.continueActiveCheckout ?? true,
          activeThread,
          activeDraftThread: latestActiveDraftThread,
          isCheckoutMissing: (cwd) =>
            isKnownMissingCheckout({ environmentId: projectRef.environmentId, cwd }),
        });
      const placement = isPlacementPinned
        ? {
            ...(options?.branch !== undefined ? { branch: options.branch } : {}),
            ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
            ...(options?.envMode !== undefined ? { envMode: options.envMode } : {}),
          }
        : placementFor(
            computerSettings?.defaultThreadEnvMode ?? DEFAULT_SERVER_SETTINGS.defaultThreadEnvMode,
          );
      // A draft can open before its computer's settings arrive (the first new
      // thread at startup). It opens on the built-in default and takes its
      // place when they come, unless the user has placed it by then.
      const placeFromSettings = (draftId: DraftId) =>
        placeDraftFromSettings(
          draftId,
          projectRef.environmentId,
          isPlacementPinned || computerSettings !== null ? null : placementFor,
        );
      if (emptyStoredDraftThread) {
        return (async () => {
          // The place goes in with the move: a draft reused from the same
          // project on another computer would otherwise land on that
          // computer's project root whatever was asked.
          setLogicalProjectDraftThreadId(
            logicalProjectKey,
            projectRef,
            emptyStoredDraftThread.draftId,
            {
              threadId: emptyStoredDraftThread.threadId,
              ...(computerSettings !== null
                ? { runtimeMode: defaultRuntimeMode, interactionMode: defaultInteractionMode }
                : {}),
              ...placement,
            },
          );
          placeFromSettings(emptyStoredDraftThread.draftId);
          writeInitialPrompt(emptyStoredDraftThread.draftId);
          focusComposer(emptyStoredDraftThread.draftId);
          // A reused draft can hold the model and agents it was set up with
          // long ago; "new thread" means today's, so the defaults are applied
          // again, after the draft is on its project (moving it drops a room).
          // The draft opens meanwhile: the defaults never hold it up.
          const defaultsApplied = setUpDraft(emptyStoredDraftThread.draftId);
          if (
            options?.navigate !== false &&
            (currentRouteTarget?.kind !== "draft" ||
              currentRouteTarget.draftId !== emptyStoredDraftThread.draftId)
          ) {
            await router.navigate({
              to: "/draft/$draftId",
              params: { draftId: emptyStoredDraftThread.draftId },
              search: preserveRightPanelSearchParamsForDraftNavigation,
              replace: options?.replace ?? false,
            });
          }
          await defaultsApplied;
        })();
      }

      if (
        !requiredThreadId &&
        latestActiveDraftThread &&
        currentRouteTarget?.kind === "draft" &&
        latestActiveDraftThread.logicalProjectKey === logicalProjectKey &&
        latestActiveDraftThread.promotedTo == null &&
        // Same content rule as above: a new-thread request while viewing an
        // invested draft mints a fresh one instead of repurposing it.
        !composerDraftHasUserContent(getComposerDraft(currentRouteTarget.draftId))
      ) {
        const currentDraftId = currentRouteTarget.draftId;
        setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, currentDraftId, {
          threadId: latestActiveDraftThread.threadId,
          createdAt: latestActiveDraftThread.createdAt,
          runtimeMode:
            computerSettings !== null ? defaultRuntimeMode : latestActiveDraftThread.runtimeMode,
          interactionMode:
            computerSettings !== null
              ? defaultInteractionMode
              : latestActiveDraftThread.interactionMode,
          ...placement,
        });
        placeFromSettings(currentDraftId);
        writeInitialPrompt(currentDraftId);
        focusComposer(currentDraftId);
        return setUpDraft(currentDraftId);
      }

      const draftId = newDraftId();
      const threadId = requiredThreadId ?? newThreadId();
      const createdAt = new Date().toISOString();
      return (async () => {
        setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
          threadId,
          createdAt,
          branch: null,
          worktreePath: null,
          envMode: "local",
          ...placement,
          runtimeMode: defaultRuntimeMode,
          interactionMode: defaultInteractionMode,
        });
        placeFromSettings(draftId);
        writeInitialPrompt(draftId);
        focusComposer(draftId);
        const defaultsApplied = setUpDraft(draftId);

        if (options?.navigate !== false) {
          await router.navigate({
            to: "/draft/$draftId",
            params: { draftId },
            search: preserveRightPanelSearchParamsForDraftNavigation,
            replace: options?.replace ?? false,
          });
        }
        await defaultsApplied;
      })();
    },
    [getCurrentRouteTarget, projectGroupingSettings, router],
  );
}

export function useNewThreadHandler() {
  const handleNewThread = useNewThreadState();

  return {
    handleNewThread,
  };
}

/**
 * Where the open thread's checkout is, for starting a thread from it: only the
 * fields `chatThreadActions` reads, so a streaming reply, which changes the
 * thread on every word, does not redraw everything that can start a thread.
 */
function createThreadContextSelector(
  ref: ScopedThreadRef | null,
): (state: AppState) => ThreadContextLike | undefined {
  return (state) => {
    const shell = ref
      ? selectEnvironmentState(state, ref.environmentId).threadShellById[ref.threadId]
      : undefined;
    return shell
      ? {
          environmentId: shell.environmentId,
          projectId: shell.projectId,
          branch: shell.branch,
          worktreePath: shell.worktreePath,
          worktreeOrigin: shell.worktreeOrigin,
        }
      : undefined;
  };
}

/**
 * Project order for Home's workspace map and the default new-thread target:
 * pinned ones first, then the rest, each part by recent activity. Dragging
 * inside a project picker only sets that menu's custom order, so it never
 * reshuffles Home or changes where a new thread starts. Sorting by activity
 * reads every thread, but the result changes only when the order does, so a
 * streaming reply bumping its thread's activity does not redraw callers.
 */
function useOrderedProjects(): Project[] {
  const pinnedProjectCwds = useUiStateStore((store) => store.pinnedProjectCwds);
  return useStore(
    useShallow(
      useCallback(
        (store: AppState) => {
          const ordered = sortScopedProjectsByActivity(
            selectWorkspaceProjectsAcrossEnvironments(store),
            selectSidebarThreadsAcrossEnvironments(store),
            "updated_at",
          );
          return pinnedProjectsFirst(ordered, pinnedProjectCwds);
        },
        [pinnedProjectCwds],
      ),
    ),
  );
}

export function useHandleNewThread() {
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const activeThread = useStore(
    useShallow(useMemo(() => createThreadContextSelector(routeThreadRef), [routeThreadRef])),
  );
  const getDraftThread = useComposerDraftStore((store) => store.getDraftThread);
  const activeDraftThread = useComposerDraftStore(() =>
    routeTarget
      ? routeTarget.kind === "server"
        ? getDraftThread(routeTarget.threadRef)
        : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
      : null,
  );
  const orderedProjects = useOrderedProjects();
  const handleNewThread = useNewThreadState();

  return {
    activeDraftThread,
    activeThread,
    defaultProjectRef: orderedProjects[0]
      ? scopeProjectRef(orderedProjects[0].environmentId, orderedProjects[0].id)
      : null,
    handleNewThread,
    orderedProjects,
    routeThreadRef,
  };
}

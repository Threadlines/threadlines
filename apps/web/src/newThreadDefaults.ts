/**
 * What a new thread starts with on a computer (Settings › Threads): the
 * computer's default model and the agents beside its own, checked against the
 * providers that computer has, and the draft step that applies them. Every
 * "new thread" surface goes through `useNewThreadState`, which calls
 * `applyNewThreadDefaultsToDraft` and places the draft where the computer's
 * "Start in" says (`placeDraftFromSettings` when it is not known yet).
 */
import {
  DEFAULT_MODEL,
  DEFAULT_NEW_THREAD_RUNTIME_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type EnvironmentId,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type NewThreadRoomAgent,
  type RuntimeMode,
  type ScopedProjectRef,
  type ServerConfig,
  type ServerProvider,
  type ThreadCreateParticipant,
  type ThreadEnvMode,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { roomsEnabled } from "@threadlines/shared/serverSettings";
import { nextRoomAgentName } from "@threadlines/shared/threadParticipants";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";

import { getPickerModelName } from "./components/chat/providerIconUtils";
import { deriveAgentStatus, isProviderReady } from "./components/settings/agentStatus";
import {
  composerDraftActiveModelSelection,
  composerDraftHasUserContent,
  DraftId,
  type DraftRoom,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "./environments/primary/context";
import { waitForSetUpProject } from "./environments/projectSetups/projectSetups";
import { useSavedEnvironmentRuntimeStore } from "./environments/runtime";
import type { NewThreadPlacement } from "./lib/chatThreadActions";
import { randomUUID } from "./lib/utils";
import { deriveLogicalProjectKeyFromSettings } from "./logicalProject";
import { getClientSettings } from "./hooks/useSettings";
import { selectProjectByRef, useStore } from "./store";
import { resolveAppModelSelectionForInstance } from "./modelSelection";
import {
  deriveDisplayProviderInstanceEntries,
  type ProviderInstanceEntry,
  resolveComposerProviderSelection,
} from "./providerInstances";
import { roomModelName } from "./rooms";
import { getServerConfig, onServerConfigUpdated, useServerConfig } from "./rpc/serverState";

/** How long a new thread waits for its computer's settings before going without. */
export const NEW_THREAD_SETTINGS_WAIT_MS = 3_000;

type ComputerConfig = Pick<ServerConfig, "settings" | "providers">;

/**
 * Whether an agent on this instance can run on the computer: false only when
 * the computer's providers are known and the instance is gone or turned off.
 * Not installed or signed out still counts: the user can fix that, and the
 * composer says so.
 */
export function canRunOnComputer(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers.length === 0) {
    return true;
  }
  return (
    deriveDisplayProviderInstanceEntries(providers).find((entry) => entry.instanceId === instanceId)
      ?.enabled === true
  );
}

/** The computer's defaults that can run there; Rooms off means no agents. */
export function resolveNewThreadDefaults(config: ComputerConfig): {
  readonly modelSelection: ModelSelection | null;
  /** The name of the thread's own agent, when other agents start beside it. */
  readonly agentRole: string | undefined;
  readonly roomAgents: ReadonlyArray<NewThreadRoomAgent>;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
} {
  const { settings, providers } = config;
  const modelSelection =
    settings.newThreadModelSelection !== null &&
    canRunOnComputer(providers, settings.newThreadModelSelection.instanceId)
      ? settings.newThreadModelSelection
      : null;
  const roomAgents = roomsEnabled(settings)
    ? settings.newThreadRoomAgents.filter((agent) =>
        canRunOnComputer(providers, agent.modelSelection.instanceId),
      )
    : [];
  return {
    modelSelection,
    agentRole: roomAgents.length > 0 ? (settings.newThreadAgentRole ?? undefined) : undefined,
    roomAgents,
    runtimeMode: settings.newThreadRuntimeMode,
    interactionMode: settings.newThreadInteractionMode,
  };
}

/**
 * The default agents as a new thread's participants: fresh ids, and names
 * numbered past the thread's own agent and each other, as adding them in the
 * model picker would.
 */
export function buildNewThreadParticipants(input: {
  readonly agents: ReadonlyArray<NewThreadRoomAgent>;
  /** The thread's own agent's model, when known. */
  readonly primaryModelSelection: ModelSelection | null;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly newId?: () => ThreadParticipantId;
}): ReadonlyArray<ThreadCreateParticipant> {
  const newId = input.newId ?? (() => ThreadParticipantId.make(randomUUID()));
  const modelName = (selection: ModelSelection) =>
    roomModelName(selection, input.instanceEntries, (model, entry) =>
      getPickerModelName(model, entry.driverKind),
    );
  const taken =
    input.primaryModelSelection === null ? [] : [modelName(input.primaryModelSelection)];
  return input.agents.map((agent) => {
    const handle = nextRoomAgentName(modelName(agent.modelSelection), taken);
    taken.push(handle);
    return {
      id: newId(),
      handle,
      modelSelection: agent.modelSelection,
      ...(agent.role !== undefined ? { role: agent.role } : {}),
    };
  });
}

/**
 * The settings and providers of the computer a thread lives on: the one this
 * app talks to for settings, or a saved computer's. Never another computer's
 * in its place (on a phone the app-wide config is whichever paired computer
 * is on screen), so the app-wide one counts only when it names this computer.
 */
export function readComputerConfig(environmentId: EnvironmentId): ServerConfig | null {
  const primaryEnvironmentId = readPrimaryEnvironmentDescriptor()?.environmentId ?? null;
  const appConfig = getServerConfig();
  // The app-wide copy goes first when it is this computer's: settings edits
  // land there before the computer confirms them.
  if (
    environmentId === primaryEnvironmentId ||
    appConfig?.environment.environmentId === environmentId
  ) {
    return appConfig;
  }
  return useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig ?? null;
}

/** {@link readComputerConfig}, kept current for a render. */
export function useComputerConfig(environmentId: EnvironmentId): ServerConfig | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const appConfig = useServerConfig();
  const savedConfig = useSavedEnvironmentRuntimeStore(
    (state) => state.byId[environmentId]?.serverConfig ?? null,
  );
  return environmentId === primaryEnvironmentId ||
    appConfig?.environment.environmentId === environmentId
    ? appConfig
    : savedConfig;
}

/**
 * The computer's config, waiting for it when it has not arrived yet (the
 * first new thread at startup), at most `timeoutMs`. Null when it never came.
 */
export function waitForComputerConfig(
  environmentId: EnvironmentId,
  timeoutMs: number = NEW_THREAD_SETTINGS_WAIT_MS,
): Promise<ServerConfig | null> {
  const ready = readComputerConfig(environmentId);
  if (ready !== null) {
    return Promise.resolve(ready);
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    // A source can deliver it while it is being subscribed to.
    const keep = (cleanup: () => void) => {
      if (settled) cleanup();
      else cleanups.push(cleanup);
    };
    const finish = (config: ServerConfig | null) => {
      if (settled) return;
      settled = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      resolve(config);
    };
    const check = () => {
      const config = readComputerConfig(environmentId);
      if (config !== null) finish(config);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    keep(() => clearTimeout(timer));
    keep(onServerConfigUpdated(check));
    keep(useSavedEnvironmentRuntimeStore.subscribe(check));
    check();
  });
}

/** The model a draft's own agent has right now, if any. */
function draftActiveSelection(draftId: DraftId): ModelSelection | null {
  return composerDraftActiveModelSelection(
    useComposerDraftStore.getState().getComposerDraft(draftId),
  );
}

/** False once a check has shown the agent can't take a turn as it is. */
function mayTakeTurn(provider: ServerProvider): boolean {
  const { kind } = deriveAgentStatus({
    enabled: provider.enabled,
    driverKind: provider.driver,
    snapshot: provider,
  });
  // An update of an installed agent finishes by itself; a first install may not.
  return kind === "ready" || kind === "checking" || (kind === "installing" && provider.installed);
}

/**
 * The agent a new thread starts on when nothing was picked and no default is
 * chosen: Codex when it is on, else the first agent that is
 * (resolveComposerProviderSelection over the composer's own order). When that
 * one is missing, signed out or broken and another agent is ready, the ready
 * one, so a first message is not held for a sign-in nobody asked for. An agent
 * the user picked is never swapped: the composer says what it needs instead.
 *
 * `current` is the agent an open draft already starts on. It stays while it
 * may take a turn, so checks that finish later don't change who a message
 * being written goes to.
 */
export function fallbackNewThreadInstanceId(
  providers: ReadonlyArray<ServerProvider>,
  current: ProviderInstanceId | null = null,
): ProviderInstanceId {
  const entries = deriveDisplayProviderInstanceEntries(providers);
  if (entries.length === 0) return current ?? ProviderInstanceId.make("codex");
  const kept = entries.find((entry) => entry.instanceId === current);
  if (kept?.enabled && mayTakeTurn(kept.snapshot)) return kept.instanceId;
  const { instanceId, driverKind } = resolveComposerProviderSelection({
    entries,
    candidates: [],
    lockedProvider: null,
    fallbackDriverKind: ProviderDriverKind.make("codex"),
  });
  const usual = entries.find((entry) => entry.instanceId === instanceId);
  if (usual === undefined || mayTakeTurn(usual.snapshot)) return instanceId;
  const ready = entries.filter((entry) => isProviderReady(entry.snapshot));
  return (
    ready.find((entry) => entry.driverKind === driverKind)?.instanceId ??
    ready[0]?.instanceId ??
    instanceId
  );
}

/**
 * {@link fallbackNewThreadInstanceId} at that agent's default model: what a
 * fresh draft's composer settles on. With no providers listed yet (still
 * loading, or no config), the draft's offline fallback, Codex at DEFAULT_MODEL.
 */
export function fallbackNewThreadModelSelection(config: ComputerConfig | null): ModelSelection {
  const offline = { instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL };
  const entries = config === null ? [] : deriveDisplayProviderInstanceEntries(config.providers);
  if (config === null || entries.length === 0) return offline;
  return defaultModelSelectionFor(config, fallbackNewThreadInstanceId(config.providers));
}

/** The model the composer runs for a pick: it, or the agent's default when it isn't offered. */
function resolveModel(
  config: ComputerConfig,
  instanceId: ProviderInstanceId,
  picked: string | null,
): string | null {
  return resolveAppModelSelectionForInstance(
    instanceId,
    { ...config.settings, ...getClientSettings() },
    config.providers,
    picked,
  );
}

/** An agent at its default model. */
export function defaultModelSelectionFor(
  config: ComputerConfig,
  instanceId: ProviderInstanceId,
): ModelSelection {
  return { instanceId, model: resolveModel(config, instanceId, null) ?? DEFAULT_MODEL };
}

/**
 * A saved selection as a thread would run it. Its agent may have stopped
 * offering the model since, and a screen that shows the pick must not name
 * one model and start another.
 */
export function offeredModelSelection(
  config: ComputerConfig,
  selection: ModelSelection,
): ModelSelection {
  const model = resolveModel(config, selection.instanceId, selection.model);
  return model === null || model === selection.model ? selection : { ...selection, model };
}

/** The model last picked on this device, if any. */
export function lastUsedSelection(): ModelSelection | null {
  const state = useComposerDraftStore.getState();
  const active = state.stickyActiveProvider;
  return active === null ? null : (state.stickyModelSelectionByProvider[active] ?? null);
}

/**
 * Everything of a draft the user can change: its composer (text, attachments,
 * model) and its agents. Each is replaced, never edited, when it changes.
 */
function draftSetup(draftId: DraftId) {
  const state = useComposerDraftStore.getState();
  const session = state.getDraftSession(draftId);
  return {
    composer: state.getComposerDraft(draftId),
    room: session?.room,
    runtimeMode: session?.runtimeMode,
    interactionMode: session?.interactionMode,
  };
}

/**
 * The latest defaults request per draft: a draft moved again while one
 * computer's settings were on their way belongs to the newer request.
 */
const latestRequestByDraft = new Map<DraftId, number>();
/** Request numbers, unique across drafts so a finished one is never mistaken for a new one. */
let lastRequest = 0;

/**
 * Sets a new thread's draft up with its computer's defaults. When that
 * computer's settings have not arrived yet (the first new thread at startup),
 * the draft is usable meanwhile and the defaults follow when they come, unless
 * the user has started on the draft by then: late settings never override
 * what the user did. `keepModel` leaves the model alone (a draft moved to
 * another computer after its model was picked).
 */
export async function applyNewThreadDefaultsToDraft(
  draftId: DraftId,
  environmentId: EnvironmentId,
  options?: {
    readonly keepModel?: boolean;
    readonly keepRuntimeMode?: boolean;
    readonly keepInteractionMode?: boolean;
  },
): Promise<void> {
  const request = ++lastRequest;
  latestRequestByDraft.set(draftId, request);
  const keepModel = options?.keepModel === true;
  const keepRuntimeMode = options?.keepRuntimeMode === true;
  const keepInteractionMode = options?.keepInteractionMode === true;
  // Access and Build/Plan follow the computer's settings without a timeout
  // (like Start in): typing in the prompt must not stop late settings from
  // applying the computer's access level, while an explicit pick stands.
  applyModesFromSettings(draftId, environmentId, { keepRuntimeMode, keepInteractionMode });
  const arrivedLate = readComputerConfig(environmentId) === null;
  if (arrivedLate) {
    // The device's last used model needs no settings: it applies now, so the
    // draft has it even if the user starts before the computer's defaults come.
    useComposerDraftStore.getState().applyNewThreadDefaults(draftId, null, options);
  }
  const setupBefore = draftSetup(draftId);
  const config = await waitForComputerConfig(environmentId);

  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (latestRequestByDraft.get(draftId) !== request) {
    // A newer request owns the draft (it moved again).
    return;
  }
  latestRequestByDraft.delete(draftId);
  const setupAfter = draftSetup(draftId);
  if (
    session === null ||
    session.environmentId !== environmentId ||
    (session.promotedTo ?? null) !== null ||
    (arrivedLate &&
      (setupAfter.composer !== setupBefore.composer || setupAfter.room !== setupBefore.room))
  ) {
    // Gone, moved, being sent, or worked on while the settings were on their way.
    return;
  }
  const applyOptions = {
    ...(keepModel ? { keepModel: true } : {}),
    keepRuntimeMode: true,
    keepInteractionMode: true,
  };

  if (config === null) {
    store.applyNewThreadDefaults(draftId, null, applyOptions);
    return;
  }
  const defaults = resolveNewThreadDefaults(config);
  let room: DraftRoom | null = null;
  if (defaults.roomAgents.length > 0) {
    const primaryModelSelection = keepModel
      ? draftActiveSelection(draftId)
      : (defaults.modelSelection ?? lastUsedSelection());
    room = {
      agents: buildNewThreadParticipants({
        agents: defaults.roomAgents,
        primaryModelSelection,
        instanceEntries: deriveDisplayProviderInstanceEntries(config.providers),
      }),
      ...(defaults.agentRole !== undefined ? { agentRole: defaults.agentRole } : {}),
    };
  }
  store.applyNewThreadDefaults(
    draftId,
    {
      modelSelection: defaults.modelSelection,
      room,
    },
    applyOptions,
  );
}

/** A draft waiting for its computer's "Start in". */
interface PendingPlacement {
  readonly environmentId: EnvironmentId;
  /** Where the draft is now. Anywhere else by the time the settings come is
   *  the user's own choice, and stands. */
  readonly opened: NewThreadPlacement;
  readonly placementFor: (startIn: ThreadEnvMode) => NewThreadPlacement;
}

/** A draft waiting for its computer's default Access and Build/Plan settings. */
interface PendingModes {
  readonly environmentId: EnvironmentId;
  readonly openedRuntimeMode: RuntimeMode;
  readonly openedInteractionMode: ProviderInteractionMode;
  readonly keepRuntimeMode: boolean;
  readonly keepInteractionMode: boolean;
}

const pendingPlacements = new Map<DraftId, PendingPlacement>();
const pendingModes = new Map<DraftId, PendingModes>();
/** Set while any draft waits: one watch on the computers' settings for all. */
let stopWatchingSettings: (() => void) | null = null;

function ensureWatchingSettings(): void {
  if (stopWatchingSettings !== null) return;
  const stops = [
    onServerConfigUpdated(settlePendingSettings),
    useSavedEnvironmentRuntimeStore.subscribe(settlePendingSettings),
  ];
  stopWatchingSettings = () => {
    for (const stop of stops) stop();
  };
}

function settlePendingSettings(): void {
  const store = useComposerDraftStore.getState();
  for (const [draftId, pending] of pendingPlacements) {
    const session = store.getDraftSession(draftId);
    if (
      session === null ||
      session.environmentId !== pending.environmentId ||
      (session.promotedTo ?? null) !== null ||
      session.branch !== pending.opened.branch ||
      session.worktreePath !== pending.opened.worktreePath ||
      session.envMode !== pending.opened.envMode
    ) {
      // Gone, moved, being sent, or placed by the user meanwhile.
      pendingPlacements.delete(draftId);
      continue;
    }
    const config = readComputerConfig(pending.environmentId);
    if (config === null) {
      continue;
    }
    pendingPlacements.delete(draftId);
    store.setDraftThreadContext(
      draftId,
      pending.placementFor(config.settings.defaultThreadEnvMode),
    );
  }
  for (const [draftId, pending] of pendingModes) {
    const session = store.getDraftSession(draftId);
    if (
      session === null ||
      session.environmentId !== pending.environmentId ||
      (session.promotedTo ?? null) !== null
    ) {
      pendingModes.delete(draftId);
      continue;
    }
    const composer = store.getComposerDraft(draftId);
    const keepRuntimeMode =
      pending.keepRuntimeMode ||
      composer?.runtimeMode != null ||
      session.runtimeMode !== pending.openedRuntimeMode;
    const keepInteractionMode =
      pending.keepInteractionMode ||
      composer?.interactionMode != null ||
      session.interactionMode !== pending.openedInteractionMode;
    if (keepRuntimeMode && keepInteractionMode) {
      pendingModes.delete(draftId);
      continue;
    }
    const config = readComputerConfig(pending.environmentId);
    if (config === null) {
      continue;
    }
    pendingModes.delete(draftId);
    const defaults = resolveNewThreadDefaults(config);
    store.applyNewThreadDefaults(
      draftId,
      {
        modelSelection: null,
        room: session.room ?? null,
        runtimeMode: defaults.runtimeMode,
        interactionMode: defaults.interactionMode,
      },
      {
        keepModel: true,
        keepRuntimeMode,
        keepInteractionMode,
      },
    );
  }
  if (pendingPlacements.size === 0 && pendingModes.size === 0) {
    stopWatchingSettings?.();
    stopWatchingSettings = null;
  }
}

/**
 * Applies a computer's default Access and Build/Plan settings to a draft: now
 * when the settings are known, else when they arrive (startup or a connecting
 * computer). Typing in the prompt never blocks them; an explicit pick does.
 */
function applyModesFromSettings(
  draftId: DraftId,
  environmentId: EnvironmentId,
  options: { readonly keepRuntimeMode: boolean; readonly keepInteractionMode: boolean },
): void {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (session === null || (options.keepRuntimeMode && options.keepInteractionMode)) {
    pendingModes.delete(draftId);
    settlePendingSettings();
    return;
  }
  const config = readComputerConfig(environmentId);
  if (config !== null) {
    pendingModes.delete(draftId);
    const defaults = resolveNewThreadDefaults(config);
    store.applyNewThreadDefaults(
      draftId,
      {
        modelSelection: null,
        room: session.room ?? null,
        runtimeMode: defaults.runtimeMode,
        interactionMode: defaults.interactionMode,
      },
      {
        keepModel: true,
        keepRuntimeMode: options.keepRuntimeMode,
        keepInteractionMode: options.keepInteractionMode,
      },
    );
    settlePendingSettings();
    return;
  }
  pendingModes.set(draftId, {
    environmentId,
    openedRuntimeMode: session.runtimeMode,
    openedInteractionMode: session.interactionMode,
    keepRuntimeMode: options.keepRuntimeMode,
    keepInteractionMode: options.keepInteractionMode,
  });
  ensureWatchingSettings();
  settlePendingSettings();
}

/**
 * Places a draft where its computer's "Start in" says: now when the settings
 * are known, else when they arrive (the first new thread at startup, or a
 * computer still connecting). `placementFor` gives the place under each
 * setting. A draft the user placed meanwhile keeps their choice. Unlike the
 * model and the agents this never gives up waiting: the built-in default
 * would start an agent in the project's own checkout on a computer set to
 * "New worktree". `null` stops waiting, for a draft that has its place.
 */
export function placeDraftFromSettings(
  draftId: DraftId,
  environmentId: EnvironmentId,
  placementFor: PendingPlacement["placementFor"] | null,
): void {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  if (placementFor === null || session === null) {
    pendingPlacements.delete(draftId);
  } else {
    pendingPlacements.set(draftId, {
      environmentId,
      opened: {
        branch: session.branch,
        worktreePath: session.worktreePath,
        envMode: session.envMode,
      },
      placementFor,
    });
    ensureWatchingSettings();
  }
  settlePendingSettings();
}

/**
 * After a worktree is deleted: the empty drafts that would have started in it
 * start where the computer's "Start in" says instead. A draft with something in
 * it stays, and the composer says its folder is gone: its words may be about
 * the code that was there, so where it goes is the user's call.
 */
export function moveEmptyDraftsOutOfWorktree(
  environmentId: EnvironmentId,
  worktreePath: string,
): void {
  const store = useComposerDraftStore.getState();
  for (const [key, session] of Object.entries(store.draftThreadsByThreadKey)) {
    const draftId = DraftId.make(key);
    if (
      session.environmentId !== environmentId ||
      (session.promotedTo ?? null) !== null ||
      !isWorkspacePathAtOrInside(session.worktreePath, worktreePath) ||
      composerDraftHasUserContent(store.getComposerDraft(draftId))
    ) {
      continue;
    }
    const projectRoot = { branch: null, worktreePath: null } as const;
    store.setDraftThreadContext(draftId, { ...projectRoot, envMode: "local" });
    placeDraftFromSettings(draftId, environmentId, (startIn) => ({
      ...projectRoot,
      envMode: startIn,
    }));
  }
}

/**
 * A draft moved to another computer before its first message takes that
 * computer's room and "Start in" (the move leaves the old computer's checkout
 * behind), and its model, mode and access too unless the user picked them.
 * A general chat (`generalChat`) has no checkout: it stays local whatever
 * "Start in" says.
 */
export function applyMovedDraftDefaults(
  draftId: DraftId,
  toEnvironmentId: EnvironmentId,
  options?: { readonly generalChat?: boolean },
): Promise<void> {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(draftId);
  const session = store.getDraftSession(draftId);
  const pickedModel = draft?.modelPicked === true;
  const pickedRuntimeMode = draft?.runtimeMode != null;
  const pickedInteractionMode = draft?.interactionMode != null;
  // Moving an un-picked draft to a computer whose settings have not arrived yet
  // must not carry Full access (or an un-picked Plan default) across computers.
  if (session !== null && readComputerConfig(toEnvironmentId) === null) {
    const safeRuntimeMode = !pickedRuntimeMode
      ? saferRuntimeMode(session.runtimeMode, DEFAULT_NEW_THREAD_RUNTIME_MODE)
      : session.runtimeMode;
    const safeInteractionMode = !pickedInteractionMode
      ? DEFAULT_PROVIDER_INTERACTION_MODE
      : session.interactionMode;
    if (
      safeRuntimeMode !== session.runtimeMode ||
      safeInteractionMode !== session.interactionMode
    ) {
      store.setDraftThreadContext(draftId, {
        runtimeMode: safeRuntimeMode,
        interactionMode: safeInteractionMode,
      });
    }
  }
  if (options?.generalChat === true) {
    store.setDraftThreadContext(draftId, { branch: null, worktreePath: null, envMode: "local" });
    placeDraftFromSettings(draftId, toEnvironmentId, null);
  } else {
    placeDraftFromSettings(draftId, toEnvironmentId, (startIn) => ({
      branch: null,
      worktreePath: null,
      envMode: startIn,
    }));
  }
  return applyNewThreadDefaultsToDraft(draftId, toEnvironmentId, {
    keepModel: pickedModel,
    keepRuntimeMode: pickedRuntimeMode,
    keepInteractionMode: pickedInteractionMode,
  });
}

/**
 * After a setup made a copy of the draft's project on another computer: the
 * draft moves to that copy, keeping its text, when it is still the one on
 * screen (`isOpen`), still unsent, still on the project it started from, and
 * the copy is the same repository. It joins the copy's sidebar project (in
 * "Separate" grouping, another one) and takes that computer's defaults.
 */
export async function moveDraftToSetUpProject(input: {
  readonly draftId: DraftId;
  readonly from: ScopedProjectRef;
  readonly to: ScopedProjectRef;
  readonly isOpen: () => boolean;
}): Promise<void> {
  const { draftId, from, to } = input;
  if (!(await waitForSetUpProject(to))) return;
  if (!input.isOpen()) return;
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  if (!draft || draft.promotedTo != null) return;
  if (draft.environmentId !== from.environmentId || draft.projectId !== from.projectId) return;
  const state = useStore.getState();
  const source = selectProjectByRef(state, from);
  const project = selectProjectByRef(state, to);
  const key = source?.repositoryIdentity?.canonicalKey;
  if (!project || key == null || project.repositoryIdentity?.canonicalKey !== key) return;
  const grouping = getClientSettings();
  useComposerDraftStore.getState().setDraftThreadContext(draftId, {
    projectRef: to,
    logicalProjectKey: deriveLogicalProjectKeyFromSettings(project, {
      sidebarProjectGroupingMode: grouping.sidebarProjectGroupingMode,
      sidebarProjectGroupingOverrides: grouping.sidebarProjectGroupingOverrides,
    }),
  });
  await applyMovedDraftDefaults(draftId, to.environmentId);
}

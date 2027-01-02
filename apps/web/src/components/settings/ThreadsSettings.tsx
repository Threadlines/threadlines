import { ArrowUpIcon, InfoIcon, PlusIcon, XIcon } from "lucide-react";
import {
  ACP_REGISTRY_DRIVER_KIND,
  type ClaudeWorkflowSize,
  type ModelSelection,
  type NewThreadRoomAgent,
  type NewWorktreeBaseFrom,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  ROOM_AGENT_ROLE_MAX_LENGTH,
  RUNTIME_MODES,
  type RuntimeMode,
} from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import {
  AGENT_INVITES_LABELS,
  AGENT_THREADS_LABELS,
  GENERAL_CHATS_PLACEMENT_LABELS,
  INTERACTION_MODE_LABELS,
  NEW_WORKTREE_BASE_LABELS,
  THREAD_ENV_MODE_LABELS,
} from "@threadlines/shared/appPlaces";
import { createModelSelection } from "@threadlines/shared/model";
import {
  agentInvitesChoice,
  agentThreadsMode,
  agentThreadsShareWorktrees,
} from "@threadlines/shared/serverSettings";
import {
  billedPerUse,
  modelBilledPerUse,
  planUnknown,
} from "@threadlines/shared/usageBackupSelection";
import * as Equal from "effect/Equal";
import { useState } from "react";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { roomsEnabledFor } from "../../hooks/useRoomsEnabled";
import { interactionModeConfig, interactionModeOptions } from "../../interactionModeOptions";
import { cn } from "../../lib/utils";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  resolveDefaultTextGenerationBackupModelSelectionState,
  resolveTextGenerationBackupModelSelectionState,
} from "../../modelSelection";
import {
  canRunOnComputer,
  fallbackNewThreadModelSelection,
  lastUsedSelection,
} from "../../newThreadDefaults";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";
import { useServerProviders } from "../../rpc/serverState";
import { runtimeModeConfig } from "../../runtimeModeOptions";
import { AccessOptionContent } from "../chat/ComposerRunControls";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { NewWorktreeBranchPicker } from "./NewWorktreeBranchPicker";
import { AgentChatReadingRow } from "./AgentChatReadingRow";
import { ProjectNotesModeRow } from "./ProjectNotesSection";
import { SidebarLayoutRow } from "./SidebarLayoutRow";
import { UsageSwitchAccountsRow } from "./UsageSwitchAccountsRow";
import { SettingsSurfaceContext, ShownPlace } from "./settingsPlaceAvailability";
import {
  ModelSelectionControl,
  TextGenerationModelControl,
  textGenerationInstanceEntries,
} from "./TextGenerationModelControl";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
/** Section note on a phone, where these settings belong to the paired computer. */
const PAIRED_COMPUTER_NOTE = "Applies to your paired computer.";

/**
 * Settings › Threads: how a new thread starts (its agent, the agents beside
 * it, where it works), what keeps work going, the model that writes titles,
 * what happens when a thread is done, and how the sidebar is laid out. What
 * agents may do inside threads is on Agent abilities. The phone shows the
 * same page; the computer's settings there are the paired computer's.
 */
export function ThreadsSettingsPanel({ surface = "full" }: { surface?: "full" | "phone" }) {
  const computerNote = surface === "phone" ? PAIRED_COMPUTER_NOTE : undefined;
  return (
    <SettingsPageContainer>
      <SettingsPageHeader section="/settings/threads" />
      <SettingsSection place="threads.newThreads" description={computerNote}>
        <NewThreadAgentRow />
        <NewThreadRoomRow />
        <NewThreadModeRow />
        <NewThreadAccessRow />
        <DefaultThreadEnvModeRow />
        <NewWorktreeBaseRow />
      </SettingsSection>

      <SettingsSection place="threads.keepingGoing" description={computerNote}>
        <UsageSwitchAccountsRow />
        <UsageSwitchBackupsRow />
        <ContinueAfterUsageLimitsRow />
        <ContinueAfterRestartRow />
        <StartAgentsWhileTypingRow />
      </SettingsSection>

      <SettingsSection place="threads.titlesAndWriting" description={computerNote}>
        <WritingModelRow />
        <BackupWritingModelRow />
      </SettingsSection>

      <SettingsSection place="threads.whenDone">
        <WrapUpIdleThreadsRow />
        <WrapUpMergedThreadsRow />
        <WrapUpChildThreadsRow />
        <ConfirmArchiveRow />
        <ConfirmDeleteRow />
      </SettingsSection>

      <SettingsSection place="threads.sidebar">
        <SidebarLayoutRow />
        <GeneralChatsPlacementRow />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

/**
 * Settings › Agent abilities: what a thread's agent may start, show and ask
 * for, Rooms, and whether agents may write project notes. All of it is the
 * computer's; on a phone, the paired computer's.
 */
export function AgentAbilitiesPanel({ surface = "full" }: { surface?: "full" | "phone" }) {
  const computerNote = surface === "phone" ? PAIRED_COMPUTER_NOTE : undefined;
  return (
    <SettingsSurfaceContext.Provider value={surface}>
      <SettingsPageContainer>
        <SettingsPageHeader section="/settings/abilities" />
        <SettingsSection place="abilities.agents" description={computerNote}>
          <AgentThreadsRow />
          <AgentThreadsShareWorktreesRow nested />
          <ShownPlace place="threads.agentChatReading">
            <AgentChatReadingRow />
          </ShownPlace>
          <AgentPagesRow />
          <ClaudeArtifactsRow nested />
          <CommandRequestsRow />
        </SettingsSection>

        <SettingsSection place="threads.rooms" description={computerNote}>
          <RoomsRow />
          <AgentInvitesRow nested />
        </SettingsSection>

        <ShownPlace place="abilities.projectNotes">
          <SettingsSection place="abilities.projectNotes" description={computerNote}>
            <ProjectNotesModeRow />
          </SettingsSection>
        </ShownPlace>
      </SettingsPageContainer>
    </SettingsSurfaceContext.Provider>
  );
}

/**
 * Keys for the agent list. Agents get ids only when a thread is opened, so
 * an agent here is its model, numbered among agents on the same model.
 */
function withListKeys(agents: ReadonlyArray<NewThreadRoomAgent>) {
  const seen = new Map<string, number>();
  return agents.map((agent, index) => {
    const base = `${agent.modelSelection.instanceId}:${agent.modelSelection.model}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { agent, key: `${base}#${count}`, index };
  });
}

/** Why a default can't be used on this computer right now, or null. */
function unusableDefaultNote(
  providers: ReturnType<typeof useServerProviders>,
  selection: ModelSelection,
  fallback: string,
): string | null {
  if (canRunOnComputer(providers, selection.instanceId)) return null;
  const entry = deriveDisplayProviderInstanceEntries(providers).find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const name = entry?.displayName ?? "This provider";
  return entry ? `${name} is turned off. ${fallback}` : `${name} isn't set up here. ${fallback}`;
}

/** The user's name for a default agent. An empty one clears it. */
function AgentNameInput({
  name,
  label,
  onChange,
}: {
  name: string | null;
  label: string;
  onChange: (name: string | null) => void;
}) {
  return (
    <DraftInput
      size="sm"
      className="w-32 text-[13px]"
      value={name ?? ""}
      placeholder="Name"
      maxLength={ROOM_AGENT_ROLE_MAX_LENGTH}
      spellCheck={false}
      aria-label={label}
      onCommit={(typed) => {
        const next = typed.trim().slice(0, ROOM_AGENT_ROLE_MAX_LENGTH) || null;
        if (next !== name) onChange(next);
      }}
    />
  );
}

/** The model and reasoning a new thread starts with, or the device's last used. */
export function NewThreadAgentRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const instanceEntries = deriveDisplayProviderInstanceEntries(serverProviders);
  const selection = settings.newThreadModelSelection;
  const role = settings.newThreadAgentRole;
  // A name tells the main agent from the others, so it needs others.
  const inRoom = roomsEnabledFor(settings) && settings.newThreadRoomAgents.length > 0;
  // Where the picker opens: a provider that is turned on.
  const firstInstanceId = (instanceEntries.find((entry) => entry.enabled) ?? instanceEntries[0])
    ?.instanceId;
  const unusable =
    selection === null
      ? null
      : unusableDefaultNote(
          serverProviders,
          selection,
          "New threads use the last-used model until it's back.",
        );
  return (
    <SettingsRow
      place="threads.agent"
      description={
        selection === null
          ? "New threads start with the model you picked last on this device."
          : inRoom
            ? "The main agent in every new thread."
            : "Every new thread starts with this model and reasoning."
      }
      status={unusable}
      resetAction={
        selection !== null || (inRoom && role !== null) ? (
          <SettingResetButton
            label="new thread agent"
            onClick={() =>
              updateSettings({ newThreadModelSelection: null, newThreadAgentRole: null })
            }
          />
        ) : null
      }
      control={
        selection !== null || firstInstanceId !== undefined ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:justify-end">
            <ModelSelectionControl
              selection={
                selection ??
                createModelSelection(firstInstanceId ?? ProviderInstanceId.make("codex"), "")
              }
              settings={settings}
              serverProviders={serverProviders}
              instanceEntries={instanceEntries}
              onSelectionChange={(next) => updateSettings({ newThreadModelSelection: next })}
              leadingChoice={{
                label: "Last used",
                description: "Whatever you picked last on this device",
                selected: selection === null,
                onSelect: () => updateSettings({ newThreadModelSelection: null }),
              }}
            />
            {inRoom ? (
              <AgentNameInput
                name={role}
                label="Name for the main agent"
                onChange={(next) => updateSettings({ newThreadAgentRole: next })}
              />
            ) : null}
          </div>
        ) : null
      }
    />
  );
}

/** A list's add button: the model picked in it joins the list. */
function AddModelButton({
  label,
  instanceEntries,
  disabled = false,
  onAdd,
}: {
  label: string;
  /** The accounts to pick from. With none, there is nothing to add. */
  instanceEntries: ReturnType<typeof deriveDisplayProviderInstanceEntries>;
  disabled?: boolean;
  onAdd: (selection: ModelSelection) => void;
}) {
  const settings = useSettings();
  const serverProviders = useServerProviders();
  // Where the picker opens: a provider that is turned on.
  const firstInstanceId = (instanceEntries.find((entry) => entry.enabled) ?? instanceEntries[0])
    ?.instanceId;
  if (firstInstanceId === undefined) return null;
  return (
    <ProviderModelPicker
      activeInstanceId={firstInstanceId}
      model=""
      lockedProvider={null}
      instanceEntries={instanceEntries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(settings, serverProviders)}
      disabled={disabled}
      triggerVariant="outline"
      triggerClassName="min-w-0 max-w-none shrink-0 text-foreground/90 hover:text-foreground"
      triggerContent={
        <span className="flex items-center gap-1.5">
          <PlusIcon aria-hidden="true" className="size-3.5" />
          <span>{label}</span>
        </span>
      }
      onInstanceModelChange={(instanceId, model) => onAdd(createModelSelection(instanceId, model))}
    />
  );
}

/** The agents every new thread starts with, beside its own. */
export function NewThreadRoomRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const instanceEntries = deriveDisplayProviderInstanceEntries(serverProviders);
  const roomsOn = roomsEnabledFor(settings);
  const agents = settings.newThreadRoomAgents;
  const write = (next: ReadonlyArray<NewThreadRoomAgent>) =>
    updateSettings({ newThreadRoomAgents: [...next] });
  const replaceAt = (index: number, agent: NewThreadRoomAgent) =>
    write(agents.map((current, at) => (at === index ? agent : current)));

  /**
   * Trades an agent's place with the main one's, each keeping its model,
   * reasoning and name, as Make main agent does on a new thread. "Last used"
   * stands for the model a new thread here would start with now: that one
   * joins the list, unless it has no name and is the model being made main.
   */
  const makeMain = (index: number, agent: NewThreadRoomAgent) => {
    const { newThreadModelSelection: chosen, newThreadAgentRole: role } = settings;
    const lastUsed = lastUsedSelection();
    const previous =
      chosen ??
      (lastUsed !== null && canRunOnComputer(serverProviders, lastUsed.instanceId)
        ? lastUsed
        : fallbackNewThreadModelSelection({ settings, providers: serverProviders }));
    const alreadyListed =
      chosen === null &&
      role === null &&
      previous.instanceId === agent.modelSelection.instanceId &&
      previous.model === agent.modelSelection.model;
    updateSettings({
      newThreadModelSelection: agent.modelSelection,
      newThreadAgentRole: agent.role ?? null,
      newThreadRoomAgents: alreadyListed
        ? agents.toSpliced(index, 1)
        : agents.with(index, { modelSelection: previous, ...(role !== null ? { role } : {}) }),
    });
  };

  return (
    <SettingsRow
      place="threads.room"
      description={
        roomsOn
          ? "Other agents every new thread starts with. They stay quiet until you or the agent asks them something."
          : "Turn on Rooms below to start threads with more than one agent."
      }
      resetAction={
        agents.length > 0 ? (
          <SettingResetButton label="new thread room" onClick={() => write([])} />
        ) : null
      }
      control={
        <AddModelButton
          label="Add agent"
          instanceEntries={instanceEntries}
          disabled={!roomsOn}
          onAdd={(modelSelection) => write([...agents, { modelSelection }])}
        />
      }
    >
      <div className={roomsOn ? "pt-1.5 pb-2.5" : "pointer-events-none pt-1.5 pb-2.5 opacity-50"}>
        {agents.length === 0 ? (
          <p className="py-1 text-[12.5px] text-muted-foreground">
            No other agents. New threads start with one agent.
          </p>
        ) : (
          <>
            <ul
              className="divide-y divide-group-divider"
              aria-label="Agents new threads start with"
            >
              {withListKeys(agents).map(({ agent, key, index }) => {
                const unusable = unusableDefaultNote(
                  serverProviders,
                  agent.modelSelection,
                  "New threads start without this agent until it's back.",
                );
                return (
                  <li key={key} className="flex flex-col gap-0.5 py-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ModelSelectionControl
                        variant="ghost"
                        selection={agent.modelSelection}
                        settings={settings}
                        serverProviders={serverProviders}
                        instanceEntries={instanceEntries}
                        onSelectionChange={(modelSelection) =>
                          replaceAt(index, { ...agent, modelSelection })
                        }
                      />
                      <AgentNameInput
                        name={agent.role ?? null}
                        label={`Name for agent ${index + 1}`}
                        onChange={(role) => {
                          const { role: _previous, ...rest } = agent;
                          replaceAt(index, role !== null ? { ...rest, role } : rest);
                        }}
                      />
                      <div className="ms-auto flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={`Make main, agent ${index + 1}`}
                          onClick={() => makeMain(index, agent)}
                        >
                          Make main
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={`Remove agent ${index + 1}`}
                          onClick={() => write(agents.filter((_, at) => at !== index))}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                    {unusable ? (
                      <p className="ps-2 text-[11.5px] text-muted-foreground">{unusable}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <p className="flex items-center gap-1.5 pt-1.5 text-[11.5px] text-muted-foreground">
              <InfoIcon aria-hidden="true" className="size-3 shrink-0" />
              Threads that start with other agents can't be reverted.
            </p>
          </>
        )}
      </div>
    </SettingsRow>
  );
}

/** Where a thread goes, in order, once its account and any it can switch to are out. */
export function UsageSwitchBackupsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  // A community agent's sign-in can't be verified, so the server never moves a thread to one.
  const instanceEntries = deriveDisplayProviderInstanceEntries(serverProviders).filter(
    (entry) => entry.driverKind !== ACP_REGISTRY_DRIVER_KIND,
  );
  const backups = settings.usageSwitchBackups;
  // Each account is listed once, so a picker leaves out the ones other rows hold.
  const unlisted = instanceEntries.filter(
    (entry) => !backups.some((backup) => backup.instanceId === entry.instanceId),
  );
  const write = (next: ReadonlyArray<ModelSelection>) =>
    updateSettings({ usageSwitchBackups: [...next] });

  return (
    <SettingsRow
      place="threads.usageSwitchBackups"
      resetAction={
        backups.length > 0 ? (
          <SettingResetButton label="other providers" onClick={() => write([])} />
        ) : null
      }
      control={
        <AddModelButton
          label="Add backup"
          instanceEntries={unlisted.filter((entry) => entry.enabled)}
          onAdd={(backup) => write([...backups, backup])}
        />
      }
    >
      <div className="pt-1.5 pb-2.5">
        {backups.length === 0 ? (
          <p className="py-1 text-[12.5px] text-muted-foreground">
            No other providers. Threads stay on their own.
          </p>
        ) : (
          <>
            <ol className="divide-y divide-group-divider" aria-label="Backups, first choice first">
              {backups.map((backup, index) => {
                const logins = serverProviders.filter(
                  ({ instanceId }) => instanceId === backup.instanceId,
                );
                const billingNote = logins.some(billedPerUse)
                  ? "This account is billed per use, so threads skip it."
                  : logins.some(planUnknown)
                    ? "Threads skip this account until Muse Code says it has a subscription."
                    : logins.some((login) => modelBilledPerUse(login, backup.model))
                      ? "This model may be billed per use, so threads skip it."
                      : null;
                const unusable =
                  unusableDefaultNote(
                    serverProviders,
                    backup,
                    "Threads skip it until it's back.",
                  ) ?? billingNote;
                return (
                  <li key={backup.instanceId} className="flex flex-col gap-0.5 py-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className="w-4 shrink-0 text-[12.5px] text-muted-foreground tabular-nums"
                      >
                        {index + 1}
                      </span>
                      <ModelSelectionControl
                        variant="ghost"
                        selection={backup}
                        settings={settings}
                        serverProviders={serverProviders}
                        instanceEntries={instanceEntries.filter(
                          (entry) =>
                            entry.instanceId === backup.instanceId || unlisted.includes(entry),
                        )}
                        onSelectionChange={(next) => write(backups.with(index, next))}
                      />
                      <div className="ms-auto flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={`Move backup ${index + 1} up`}
                          disabled={index === 0}
                          onClick={() =>
                            write(backups.toSpliced(index, 1).toSpliced(index - 1, 0, backup))
                          }
                        >
                          <ArrowUpIcon className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          aria-label={`Remove backup ${index + 1}`}
                          onClick={() => write(backups.toSpliced(index, 1))}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                    {unusable ? (
                      <p className="ps-7.5 text-[11.5px] text-muted-foreground">{unusable}</p>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            <p className="flex items-start gap-1.5 pt-1.5 text-[11.5px] text-muted-foreground">
              <InfoIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
              Only threads on an account listed here or in Switch accounts automatically move, and
              they stay on the new provider.
            </p>
          </>
        )}
      </div>
    </SettingsRow>
  );
}

export function NewThreadModeRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const mode = settings.newThreadInteractionMode;
  const current = interactionModeConfig[mode];
  const CurrentIcon = current.icon;
  return (
    <SettingsRow
      place="threads.mode"
      resetAction={
        mode !== DEFAULT_UNIFIED_SETTINGS.newThreadInteractionMode ? (
          <SettingResetButton
            label="build or plan"
            onClick={() =>
              updateSettings({
                newThreadInteractionMode: DEFAULT_UNIFIED_SETTINGS.newThreadInteractionMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (value === "default" || value === "plan") {
              updateSettings({ newThreadInteractionMode: value satisfies ProviderInteractionMode });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Default build or plan mode">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <CurrentIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <SelectValue>{INTERACTION_MODE_LABELS[mode]}</SelectValue>
            </span>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={false}>
            {interactionModeOptions.map((option) => {
              const Icon = option.icon;
              return (
                <SelectItem key={option.mode} value={option.mode} className="min-w-60 py-2">
                  <div className="grid min-w-0 gap-0.5">
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Icon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      {INTERACTION_MODE_LABELS[option.mode]}
                    </span>
                    <span className="text-muted-foreground text-xs leading-4">
                      {option.description}
                    </span>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function NewThreadAccessRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const mode = settings.newThreadRuntimeMode;
  const current = runtimeModeConfig[mode];
  const CurrentIcon = current.icon;
  return (
    <SettingsRow
      place="threads.access"
      resetAction={
        mode !== DEFAULT_UNIFIED_SETTINGS.newThreadRuntimeMode ? (
          <SettingResetButton
            label="new thread access"
            onClick={() =>
              updateSettings({
                newThreadRuntimeMode: DEFAULT_UNIFIED_SETTINGS.newThreadRuntimeMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (RUNTIME_MODES.includes(value as RuntimeMode)) {
              updateSettings({ newThreadRuntimeMode: value as RuntimeMode });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-auto sm:min-w-44" aria-label="Default access level">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <CurrentIcon
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0",
                  mode === "full-access" ? "text-warning-foreground" : "text-muted-foreground",
                )}
              />
              <SelectValue>{current.label}</SelectValue>
            </span>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={false}>
            {RUNTIME_MODES.map((candidate) => (
              <SelectItem key={candidate} value={candidate} className="min-w-64 py-2">
                <AccessOptionContent
                  option={{ mode: candidate, ...runtimeModeConfig[candidate] }}
                />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function DefaultThreadEnvModeRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.startIn"
      resetAction={
        settings.defaultThreadEnvMode !== DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode ? (
          <SettingResetButton
            label="start in"
            onClick={() =>
              updateSettings({
                defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.defaultThreadEnvMode}
          onValueChange={(value) => {
            if (value === "local" || value === "worktree") {
              updateSettings({ defaultThreadEnvMode: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Default thread mode">
            <SelectValue>{THREAD_ENV_MODE_LABELS[settings.defaultThreadEnvMode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="local">{THREAD_ENV_MODE_LABELS.local}</SelectItem>
            <SelectItem value="worktree">{THREAD_ENV_MODE_LABELS.worktree}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

const NEW_WORKTREE_BASE_OPTIONS = [
  {
    value: "default",
    label: NEW_WORKTREE_BASE_LABELS.default,
    description: "Each new worktree starts from the project's default branch, usually main.",
  },
  {
    value: "current",
    label: NEW_WORKTREE_BASE_LABELS.current,
    description: "Each new worktree starts from the branch your project folder is on.",
  },
  {
    value: "named",
    label: NEW_WORKTREE_BASE_LABELS.named,
    description:
      "Each new worktree starts from this branch, or the default branch where it's missing.",
  },
] as const satisfies ReadonlyArray<{
  value: NewWorktreeBaseFrom;
  label: string;
  description: string;
}>;

/** Where a new worktree starts when the thread's branch picker is left alone. */
export function NewWorktreeBaseRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const base = settings.newWorktreeBase;
  const selected =
    NEW_WORKTREE_BASE_OPTIONS.find((option) => option.value === base.from) ??
    NEW_WORKTREE_BASE_OPTIONS[0];
  return (
    <SettingsRow
      place="threads.worktreesFrom"
      description={
        base.from === "named" && base.branch.length === 0
          ? "Pick a branch. Until you do, new worktrees start from the default branch."
          : selected.description
      }
      resetAction={
        base.from !== DEFAULT_UNIFIED_SETTINGS.newWorktreeBase.from ? (
          <SettingResetButton
            label="new worktrees from"
            onClick={() =>
              updateSettings({ newWorktreeBase: DEFAULT_UNIFIED_SETTINGS.newWorktreeBase })
            }
          />
        ) : null
      }
      control={
        <>
          {base.from === "named" ? (
            <NewWorktreeBranchPicker
              className="w-full sm:w-44"
              value={base.branch}
              open={branchPickerOpen}
              onOpenChange={setBranchPickerOpen}
              onChange={(branch) => updateSettings({ newWorktreeBase: { ...base, branch } })}
            />
          ) : null}
          <Select
            value={base.from}
            onValueChange={(value) => {
              const option = NEW_WORKTREE_BASE_OPTIONS.find((entry) => entry.value === value);
              if (!option) return;
              updateSettings({ newWorktreeBase: { ...base, from: option.value } });
              // Another branch means nothing until one is picked.
              if (option.value === "named" && base.branch.length === 0) {
                setBranchPickerOpen(true);
              }
            }}
          >
            <SelectTrigger className="w-full sm:w-44" aria-label="New worktrees start from">
              <SelectValue>{selected.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {NEW_WORKTREE_BASE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </>
      }
    />
  );
}

export function RoomsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const roomsOn = roomsEnabledFor(settings);
  return (
    <SettingsRow
      place="threads.enableRooms"
      description="Let a thread hold more than one agent. Rooms have no revert. Applies on every device using this computer."
      resetAction={
        !roomsOn ? (
          <SettingResetButton label="rooms" onClick={() => updateSettings({ enableRooms: true })} />
        ) : null
      }
      control={
        <Switch
          checked={roomsOn}
          onCheckedChange={(checked) => updateSettings({ enableRooms: Boolean(checked) })}
          aria-label="Enable rooms"
        />
      }
    />
  );
}

export function AgentPagesRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const pagesOn = settings.enableAgentPages !== false;
  return (
    <SettingsRow
      place="threads.agentPages"
      resetAction={
        !pagesOn ? (
          <SettingResetButton
            label="agent pages"
            onClick={() => updateSettings({ enableAgentPages: true })}
          />
        ) : null
      }
      control={
        <Switch
          checked={pagesOn}
          onCheckedChange={(checked) => updateSettings({ enableAgentPages: Boolean(checked) })}
          aria-label="Enable agent pages"
        />
      }
    />
  );
}

/** `ask_user_to_run`: on unless turned off. */
export function CommandRequestsRow() {
  const settings = useSettings();
  const requestsOn = settings.enableCommandRequests !== false;
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.commandRequests"
      resetAction={
        !requestsOn ? (
          <SettingResetButton
            label="command requests"
            onClick={() => updateSettings({ enableCommandRequests: true })}
          />
        ) : null
      }
      control={
        <Switch
          checked={requestsOn}
          onCheckedChange={(checked) => updateSettings({ enableCommandRequests: Boolean(checked) })}
          aria-label="Enable command requests"
        />
      }
    />
  );
}

/** Early agent starts: on unless turned off. */
export function StartAgentsWhileTypingRow() {
  const settings = useSettings();
  const startOn = settings.startAgentsWhileTyping !== false;
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.startWhileTyping"
      resetAction={
        !startOn ? (
          <SettingResetButton
            label="start agents while you type"
            onClick={() => updateSettings({ startAgentsWhileTyping: true })}
          />
        ) : null
      }
      control={
        <Switch
          checked={startOn}
          onCheckedChange={(checked) =>
            updateSettings({ startAgentsWhileTyping: Boolean(checked) })
          }
          aria-label="Start agents while you type"
        />
      }
    />
  );
}

/**
 * Claude's own publishing, beside agent pages: off unless chosen, because it
 * uploads the page. It rides on agent pages, so it is off while they are.
 */
export function ClaudeArtifactsRow({ nested = false }: { readonly nested?: boolean }) {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const pagesOn = settings.enableAgentPages !== false;
  const artifactsOn = settings.enableClaudeArtifacts === true;
  return (
    <SettingsRow
      place="threads.claudeArtifacts"
      nested={nested}
      inactive={!pagesOn}
      description={
        pagesOn
          ? "Claude can also publish a page to claude.ai for a link you can share, which uploads it to Anthropic."
          : "Turn on agent pages to use this."
      }
      resetAction={
        artifactsOn ? (
          <SettingResetButton
            label="Claude artifacts"
            onClick={() => updateSettings({ enableClaudeArtifacts: false })}
          />
        ) : null
      }
      control={
        <Switch
          checked={artifactsOn && pagesOn}
          disabled={!pagesOn}
          onCheckedChange={(checked) => updateSettings({ enableClaudeArtifacts: Boolean(checked) })}
          aria-label="Enable Claude artifacts"
        />
      }
    />
  );
}

const CLAUDE_WORKFLOW_SIZE_LABELS: Record<ClaudeWorkflowSize, string> = {
  default: "Claude's default",
  small: "Small",
  medium: "Medium",
  large: "Large",
  unrestricted: "Any",
};

/** What each size aims for, in Claude's own terms. */
const CLAUDE_WORKFLOW_SIZE_NOTES: Record<ClaudeWorkflowSize, string> = {
  default:
    "How many agents Claude aims for in a workflow. Its default is fewer than 10, or 5 on the Pro plan.",
  small: "Claude aims for fewer than 5 agents in a workflow.",
  medium: "Claude aims for fewer than 10 agents in a workflow.",
  large: "Claude aims for fewer than 50 agents in a workflow.",
  unrestricted: "Claude sizes each workflow to the task, with no limit on agents.",
};

function isClaudeWorkflowSize(value: unknown): value is ClaudeWorkflowSize {
  return typeof value === "string" && Object.hasOwn(CLAUDE_WORKFLOW_SIZE_LABELS, value);
}

/**
 * How many agents Claude aims for when it writes a workflow (Ultracode, or a
 * request for one), for every Claude account. A setting of this computer's
 * server, read before each message, so running threads follow it from their
 * next message.
 */
export function ClaudeWorkflowSizeRow({
  includePlaceAnchor = true,
}: {
  readonly includePlaceAnchor?: boolean;
} = {}) {
  const size = useSettings((settings) => settings.claudeWorkflowSize);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.claudeWorkflowSize"
      includePlaceAnchor={includePlaceAnchor}
      description={CLAUDE_WORKFLOW_SIZE_NOTES[size]}
      resetAction={
        size !== "default" ? (
          <SettingResetButton
            label="Claude workflow size"
            onClick={() => updateSettings({ claudeWorkflowSize: "default" })}
          />
        ) : null
      }
      control={
        <Select
          value={size}
          onValueChange={(value) => {
            if (isClaudeWorkflowSize(value)) {
              updateSettings({ claudeWorkflowSize: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Claude workflow size">
            <SelectValue>{CLAUDE_WORKFLOW_SIZE_LABELS[size]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(CLAUDE_WORKFLOW_SIZE_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Claude Code Mode (experimental): Claude writes a short script that makes
 * several tool calls in one step. Off unless chosen. A Claude conversation
 * reads it when it starts and keeps that mode for its life, because Claude
 * Code reopens a Code Mode conversation only in Code Mode, so a change never
 * restarts or switches a chat already under way.
 */
export function ClaudeCodeModeRow({
  includePlaceAnchor = true,
}: {
  readonly includePlaceAnchor?: boolean;
} = {}) {
  const on = useSettings((settings) => settings.enableClaudeCodeMode === true);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.claudeCodeMode"
      includePlaceAnchor={includePlaceAnchor}
      description="Experimental. Claude runs several tools from one short script, which uses less context. New Claude chats only, and auto mode checks the script rather than each tool call."
      resetAction={
        on ? (
          <SettingResetButton
            label="Claude Code Mode"
            onClick={() => updateSettings({ enableClaudeCodeMode: false })}
          />
        ) : null
      }
      control={
        <Switch
          checked={on}
          onCheckedChange={(checked) => updateSettings({ enableClaudeCodeMode: Boolean(checked) })}
          aria-label="Enable Claude Code Mode"
        />
      }
    />
  );
}

/**
 * Turns on "Continue at reset" for every thread a Claude or Codex usage limit
 * stops, the switch on the limit's notice above the composer. Read by the
 * thread's computer as each limit lands.
 */
export function ContinueAfterUsageLimitsRow() {
  const on = useSettings((settings) => settings.continueAfterUsageLimits);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.continueAfterUsageLimits"
      description="When a Claude or Codex usage limit stops a thread, it continues on its own once the limit resets, while Threadlines is running on that computer. A thread an agent started waits too, and answers that agent after."
      resetAction={
        on ? (
          <SettingResetButton
            label="Continue after usage limits"
            onClick={() => updateSettings({ continueAfterUsageLimits: false })}
          />
        ) : null
      }
      control={
        <Switch
          checked={on}
          onCheckedChange={(checked) =>
            updateSettings({ continueAfterUsageLimits: Boolean(checked) })
          }
          aria-label="Continue after usage limits"
        />
      }
    />
  );
}

/**
 * Whether a turn a server restart cut off continues by itself when the server
 * starts again. Read by the thread's computer at startup.
 */
export function ContinueAfterRestartRow() {
  const on = useSettings((settings) => settings.continueAfterRestart);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.continueAfterRestart"
      resetAction={
        on ? null : (
          <SettingResetButton
            label="Continue after a restart"
            onClick={() => updateSettings({ continueAfterRestart: true })}
          />
        )
      }
      control={
        <Switch
          checked={on}
          onCheckedChange={(checked) => updateSettings({ continueAfterRestart: Boolean(checked) })}
          aria-label="Continue after a restart"
        />
      }
    />
  );
}

/**
 * Whether the thread's agent may bring in another agent for a review.
 * A setting of this computer's server:
 * the agents ask through it.
 */
export function AgentInvitesRow({ nested = false }: { readonly nested?: boolean }) {
  const mode = useSettings((settings) => agentInvitesChoice(settings));
  const roomsOn = useSettings((settings) => roomsEnabledFor(settings));
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.agentInvites"
      nested={nested}
      inactive={!roomsOn}
      description={
        !roomsOn
          ? "Turn on Rooms to let the thread's agent bring in another model to review its work."
          : mode === "auto"
            ? "The thread's agent can bring in another model to review its work without asking you. That can spend another provider's quota, and one it adds as a teammate turns revert off for good."
            : mode === "ask"
              ? "The thread's agent can ask to bring in another model to review its work. You decide each time: a one-off review, adding it to the thread, or not now."
              : "The thread's agent never brings in another model."
      }
      resetAction={
        mode !== "ask" ? (
          <SettingResetButton
            label="agents bringing in other agents"
            onClick={() => updateSettings({ agentInvites: "ask" })}
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          disabled={!roomsOn}
          onValueChange={(value) => {
            if (value === "off" || value === "ask" || value === "auto") {
              updateSettings({ agentInvites: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Agents bringing in other agents">
            <SelectValue>{AGENT_INVITES_LABELS[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="off">{AGENT_INVITES_LABELS.off}</SelectItem>
            <SelectItem value="ask">{AGENT_INVITES_LABELS.ask}</SelectItem>
            <SelectItem value="auto">{AGENT_INVITES_LABELS.auto}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Whether the thread's agent may start threads of its own.
 * A setting of this computer's server, like
 * invites, but independent of Rooms: a thread with one agent can start them.
 */
export function AgentThreadsRow() {
  const mode = useSettings((settings) => agentThreadsMode(settings));
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.agentThreads"
      description={
        mode === "auto"
          ? "The agent can start threads and create or edit scheduled tasks without asking. Deleting a task always needs your approval."
          : mode === "ask"
            ? "The thread's agent can ask to start threads of its own or change scheduled tasks, and you decide each time."
            : "The thread's agent never starts threads of its own or changes scheduled tasks."
      }
      resetAction={
        mode !== "ask" ? (
          <SettingResetButton
            label="agents can start threads"
            onClick={() => updateSettings({ agentThreads: "ask" })}
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (value === "off" || value === "ask" || value === "auto") {
              updateSettings({ agentThreads: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Agents can start threads">
            <SelectValue>{AGENT_THREADS_LABELS[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="off">{AGENT_THREADS_LABELS.off}</SelectItem>
            <SelectItem value="ask">{AGENT_THREADS_LABELS.ask}</SelectItem>
            <SelectItem value="auto">{AGENT_THREADS_LABELS.auto}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Whether a thread an agent starts or messages may work in another thread's
 * checkout instead of a new worktree.
 * Off unless chosen: two threads then share one set of files.
 * It rides on agents starting threads, so it is off while that is.
 */
export function AgentThreadsShareWorktreesRow({ nested = false }: { readonly nested?: boolean }) {
  const threadsOn = useSettings((settings) => agentThreadsMode(settings) !== "off");
  const sharing = useSettings((settings) => agentThreadsShareWorktrees(settings));
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.agentThreadsShareWorktrees"
      nested={nested}
      inactive={!threadsOn}
      description={
        !threadsOn
          ? "Turn on Agents can start threads to use this."
          : sharing
            ? "An agent can put a thread in another thread's checkout, so it works on that thread's files. Only one of them should work at a time."
            : "A thread an agent starts never works in another thread's checkout."
      }
      resetAction={
        sharing ? (
          <SettingResetButton
            label="threads can share a checkout"
            onClick={() => updateSettings({ agentThreadsShareWorktrees: false })}
          />
        ) : null
      }
      control={
        <Switch
          checked={sharing && threadsOn}
          disabled={!threadsOn}
          onCheckedChange={(checked) =>
            updateSettings({ agentThreadsShareWorktrees: Boolean(checked) })
          }
          aria-label="Threads can share a checkout"
        />
      }
    />
  );
}

/** What both writing-model rows read: the writing model, its backup, and who can serve them. */
function useWritingModels() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const instanceEntries = textGenerationInstanceEntries(serverProviders);
  const primaryDriverKind =
    instanceEntries.find((entry) => entry.instanceId === textGenerationModelSelection.instanceId)
      ?.driverKind ?? DEFAULT_DRIVER_KIND;
  const backupSelection = resolveTextGenerationBackupModelSelectionState(
    settings,
    serverProviders,
    textGenerationModelSelection,
  );
  const defaultBackupSelection = resolveDefaultTextGenerationBackupModelSelectionState(
    settings,
    serverProviders,
    textGenerationModelSelection,
  );
  // The backup must sit on a different provider than the writing model.
  const backupInstanceEntries = instanceEntries.filter(
    (entry) => entry.driverKind !== primaryDriverKind,
  );
  const isWritingModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const isBackupDirty = !Equal.equals(
    settings.textGenerationBackupModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationBackupModelSelection ?? null,
  );

  return {
    settings,
    updateSettings,
    serverProviders,
    textGenerationModelSelection,
    instanceEntries,
    backupSelection,
    defaultBackupSelection,
    backupInstanceEntries,
    isWritingModelDirty,
    isBackupDirty,
  };
}

/** The model that writes thread titles (and source control text by default). */
export function WritingModelRow() {
  const {
    settings,
    updateSettings,
    serverProviders,
    textGenerationModelSelection,
    instanceEntries,
    isWritingModelDirty,
  } = useWritingModels();
  return (
    <SettingsRow
      place="threads.writingModel"
      resetAction={
        isWritingModelDirty ? (
          <SettingResetButton
            label="writing model"
            onClick={() =>
              updateSettings({
                textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
              })
            }
          />
        ) : null
      }
      control={
        <TextGenerationModelControl
          selection={textGenerationModelSelection}
          settings={settings}
          serverProviders={serverProviders}
          instanceEntries={instanceEntries}
          onSelectionChange={(nextSelection, change) => {
            const nextPrimarySelection = resolveAppModelSelectionState(
              { ...settings, textGenerationModelSelection: nextSelection },
              serverProviders,
            );
            updateSettings({
              textGenerationModelSelection: nextPrimarySelection,
              // Switching providers can invalidate the backup (it must sit
              // on a different driver), so re-resolve it alongside.
              ...(change === "instanceModel" && settings.textGenerationBackupModelSelection !== null
                ? {
                    textGenerationBackupModelSelection:
                      resolveTextGenerationBackupModelSelectionState(
                        { ...settings, textGenerationModelSelection: nextPrimarySelection },
                        serverProviders,
                        nextPrimarySelection,
                      ),
                  }
                : {}),
            });
          }}
        />
      }
    />
  );
}

/** The writing model's backup, on a different provider. */
export function BackupWritingModelRow() {
  const {
    settings,
    updateSettings,
    serverProviders,
    textGenerationModelSelection,
    backupSelection,
    defaultBackupSelection,
    backupInstanceEntries,
    isBackupDirty,
  } = useWritingModels();
  return (
    <SettingsRow
      place="threads.backupWritingModel"
      resetAction={
        isBackupDirty ? (
          <SettingResetButton
            label="backup writing model"
            onClick={() =>
              updateSettings({
                textGenerationBackupModelSelection:
                  DEFAULT_UNIFIED_SETTINGS.textGenerationBackupModelSelection,
              })
            }
          />
        ) : null
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {backupSelection ? (
            <TextGenerationModelControl
              selection={backupSelection}
              settings={settings}
              serverProviders={serverProviders}
              instanceEntries={backupInstanceEntries}
              onSelectionChange={(nextSelection) => {
                const nextBackupSelection = resolveTextGenerationBackupModelSelectionState(
                  { ...settings, textGenerationBackupModelSelection: nextSelection },
                  serverProviders,
                  textGenerationModelSelection,
                );
                if (!nextBackupSelection) return;
                updateSettings({ textGenerationBackupModelSelection: nextBackupSelection });
              }}
            />
          ) : defaultBackupSelection ? (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              onClick={() =>
                updateSettings({ textGenerationBackupModelSelection: defaultBackupSelection })
              }
            >
              <PlusIcon className="size-3.5" />
              <span>Add backup</span>
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">No different provider ready</span>
          )}
        </div>
      }
    />
  );
}

export function WrapUpIdleThreadsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      id="wrap-up-idle-threads"
      place="threads.wrapUpIdle"
      resetAction={
        settings.wrapUpIdleThreads !== DEFAULT_UNIFIED_SETTINGS.wrapUpIdleThreads ? (
          <SettingResetButton
            label="wrap up idle threads"
            onClick={() =>
              updateSettings({ wrapUpIdleThreads: DEFAULT_UNIFIED_SETTINGS.wrapUpIdleThreads })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.wrapUpIdleThreads}
          onCheckedChange={(checked) => updateSettings({ wrapUpIdleThreads: Boolean(checked) })}
          aria-label="Wrap up idle threads"
        />
      }
    />
  );
}

export function WrapUpMergedThreadsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      id="wrap-up-merged-threads"
      place="threads.wrapUpMerged"
      description="Move a thread to Wrapped when its pull request merges or closes, unless it's pinned. A new message brings it back, and a thread's pull request row can say otherwise."
      resetAction={
        settings.wrapUpThreadsOnPullRequestSettled !==
        DEFAULT_UNIFIED_SETTINGS.wrapUpThreadsOnPullRequestSettled ? (
          <SettingResetButton
            label="wrap up merged threads"
            onClick={() =>
              updateSettings({
                wrapUpThreadsOnPullRequestSettled:
                  DEFAULT_UNIFIED_SETTINGS.wrapUpThreadsOnPullRequestSettled,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.wrapUpThreadsOnPullRequestSettled}
          onCheckedChange={(checked) =>
            updateSettings({ wrapUpThreadsOnPullRequestSettled: Boolean(checked) })
          }
          aria-label="Wrap up merged threads"
        />
      }
    />
  );
}

export function WrapUpChildThreadsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      id="wrap-up-finished-child-threads"
      place="threads.wrapUpChildren"
      resetAction={
        settings.wrapUpChildThreadsOnFinish !==
        DEFAULT_UNIFIED_SETTINGS.wrapUpChildThreadsOnFinish ? (
          <SettingResetButton
            label="wrap up finished child threads"
            onClick={() =>
              updateSettings({
                wrapUpChildThreadsOnFinish: DEFAULT_UNIFIED_SETTINGS.wrapUpChildThreadsOnFinish,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.wrapUpChildThreadsOnFinish}
          onCheckedChange={(checked) =>
            updateSettings({ wrapUpChildThreadsOnFinish: Boolean(checked) })
          }
          aria-label="Wrap up finished child threads"
        />
      }
    />
  );
}

export function ConfirmArchiveRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.confirmArchive"
      resetAction={
        settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive ? (
          <SettingResetButton
            label="confirm archive"
            onClick={() =>
              updateSettings({
                confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmThreadArchive}
          onCheckedChange={(checked) => updateSettings({ confirmThreadArchive: Boolean(checked) })}
          aria-label="Confirm thread archiving"
        />
      }
    />
  );
}

export function ConfirmDeleteRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="threads.confirmDelete"
      resetAction={
        settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete ? (
          <SettingResetButton
            label="confirm delete"
            onClick={() =>
              updateSettings({ confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.confirmThreadDelete}
          onCheckedChange={(checked) => updateSettings({ confirmThreadDelete: Boolean(checked) })}
          aria-label="Confirm thread deletion"
        />
      }
    />
  );
}

/** Where General Chats live on this device: their own page, or a section in Threads. */
export function GeneralChatsPlacementRow() {
  const placement = useSettings((settings) => settings.generalChatsPlacement);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      id="general-chats-placement"
      place="threads.generalChats"
      resetAction={
        placement !== DEFAULT_UNIFIED_SETTINGS.generalChatsPlacement ? (
          <SettingResetButton
            label="general chats"
            onClick={() =>
              updateSettings({
                generalChatsPlacement: DEFAULT_UNIFIED_SETTINGS.generalChatsPlacement,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={placement}
          onValueChange={(value) => {
            if (value === "page" || value === "threads") {
              updateSettings({ generalChatsPlacement: value });
            }
          }}
        >
          <SelectTrigger
            className="w-full sm:w-44"
            aria-label="General chats"
            data-testid="general-chats-placement"
          >
            <SelectValue>{GENERAL_CHATS_PLACEMENT_LABELS[placement]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="page">{GENERAL_CHATS_PLACEMENT_LABELS.page}</SelectItem>
            <SelectItem value="threads">{GENERAL_CHATS_PLACEMENT_LABELS.threads}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

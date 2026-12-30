/** Choose where a chat goes once its own provider has no account left: the user's ordered backups. */
import {
  type MessageAgentModel,
  type ModelSelection,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type TurnId,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import {
  backupModelHasRoom,
  hasConfiguredUsageCaps,
  sameProviderAccount,
  selectUsageAccount,
  sharesUsageHistory,
} from "./usageAccountSelection.ts";
import { providerNotReady } from "./providerAuth.ts";
import { hasPerUseBilling } from "./usageLimits.ts";

/** The user's lists and the latest reading of every login, as routing holds them. */
interface UsageBackupLists {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly backups: readonly ModelSelection[];
  readonly providers: readonly ServerProvider[];
  readonly nowMs: number;
}

interface UsageBackupInput extends UsageBackupLists {
  /** The login the chat runs on now. */
  readonly current: ProviderInstanceId;
  /** Logins this chain already used. */
  readonly excluded?: readonly ProviderInstanceId[];
  readonly runtimeMode: RuntimeMode;
  /** The move takes a picture along. */
  readonly withPicture?: boolean;
}

/** Two logins with one id leave it unclear which a pick means, so neither is used. */
function onlyProvider(
  providers: readonly ServerProvider[],
  instanceId: ProviderInstanceId,
): ServerProvider | undefined {
  const matches = providers.filter((provider) => provider.instanceId === instanceId);
  return matches.length === 1 ? matches[0] : undefined;
}

function included(
  accounts: readonly UsageSwitchAccount[],
  instanceId: ProviderInstanceId,
): boolean {
  return accounts.some((account) => account.instanceId === instanceId);
}

/** Whether a pick with separate history needs the one-time permission on a direct send. */
export function needsDirectHandoff(
  input: UsageBackupLists & {
    readonly current: ProviderInstanceId;
    readonly selection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
  },
): boolean {
  const { accounts, backups, current, selection } = input;
  if (backups.length > 0 || !included(accounts, selection.instanceId)) return false;
  if (included(accounts, current)) return true;

  // Outside the pool, ordinary routing already accepts the pick if it wins the comparison.
  const ranked = selectUsageAccount(input);
  return ranked.kind !== "selected" || ranked.instanceId !== selection.instanceId;
}

/** Only a chat on a login the user listed, in either list, may leave its provider. */
function mayLeave({ accounts, backups, current }: UsageBackupInput): boolean {
  return included(accounts, current) || backups.some((entry) => entry.instanceId === current);
}

/** The included accounts, with each named login that is only a backup: a chat can leave or rejoin it. */
export function usagePool(
  { accounts, backups }: Pick<UsageBackupLists, "accounts" | "backups">,
  ...logins: readonly ProviderInstanceId[]
): readonly UsageSwitchAccount[] {
  const onlyBackups = [...new Set(logins)].filter(
    (login) => !included(accounts, login) && backups.some((entry) => entry.instanceId === login),
  );
  return [...accounts, ...onlyBackups.map((instanceId) => ({ instanceId }))];
}

/** Every entry for a login this chat already ran on. Another one would reach the same limit. */
export function usedLogins({
  providers,
  current,
  excluded = [],
}: Pick<UsageBackupInput, "providers" | "current" | "excluded">): ProviderInstanceId[] {
  const used = new Set([current, ...excluded]);
  const twins = providers.filter(
    (entry) =>
      !used.has(entry.instanceId) &&
      providers.some((other) => used.has(other.instanceId) && sameProviderAccount(entry, other)),
  );
  return [...excluded, ...twins.map((entry) => entry.instanceId)];
}

function hasIdentity({ auth }: ServerProvider): boolean {
  return Boolean(auth.email?.trim() || auth.accountId?.trim());
}

/** A second entry for an included login must not get around its cap, even when one can't be read. */
export function mayShareCap(
  target: ServerProvider,
  accounts: readonly UsageSwitchAccount[],
  providers: readonly ServerProvider[],
): boolean {
  return accounts.some((account) => {
    const other = onlyProvider(providers, account.instanceId);
    if (!other) return false;
    return (
      sameProviderAccount(target, other) ||
      (hasConfiguredUsageCaps(account) &&
        other.driver === target.driver &&
        !(hasIdentity(target) && hasIdentity(other)))
    );
  });
}

/** Sign-ins billed per use beyond those the account pool refuses, such as Google Cloud and AI gateways. */
export function billedPerUse(provider: ServerProvider): boolean {
  const type = (provider.auth.type ?? "").toLowerCase().replace(/[\s_-]+/gu, "");
  return (
    hasPerUseBilling(provider) ||
    provider.auth.subscriptionActive === false ||
    /^gcp$|apikey$/u.test(type) ||
    // fx names where its credential came from. Only these plans aren't billed per use,
    // and a key for one of them, from anywhere, still is.
    (provider.driver === "fx" &&
      (/key|env/u.test(type) || !/chatgpt|codex|grok|xai|google|gemini/u.test(type)))
  );
}

/** A Meta account that may lack a subscription, and so be billed per use: Muse can't always say. */
export function planUnknown({ driver, auth }: ServerProvider): boolean {
  return driver === "muse" && auth.type === "metaAccount" && auth.subscriptionActive === undefined;
}

/** Whether another signed-in login could take over from `current`, once the user lists them. */
export function hasOtherSwitchLogin(
  providers: readonly ServerProvider[],
  current: ProviderInstanceId,
): boolean {
  const twins = usedLogins({ providers, current });
  return providers.some(
    (provider) =>
      provider.instanceId !== current &&
      !twins.includes(provider.instanceId) &&
      provider.auth.status === "authenticated" &&
      providerNotReady(provider) === null &&
      !billedPerUse(provider),
  );
}

/** Whether the provider charges for each use of this model, or may, such as a paid OpenCode Zen one. */
export function modelBilledPerUse({ models }: ServerProvider, model: string): boolean {
  return models.some(({ slug, billedPerUse: billed }) => slug === model && billed === true);
}

/** Whether the provider says this model takes no pictures. The message box refuses them on the same word. */
function takesNoPictures({ models }: ServerProvider, model: string): boolean {
  const modalities = models.find(({ slug }) => slug === model)?.capabilities?.inputModalities;
  return modalities !== undefined && !modalities.includes("image");
}

/** Whether a move to this login and model could cost the user more than their plans do. */
export function mayBill(provider: ServerProvider, model: string): boolean {
  return billedPerUse(provider) || planUnknown(provider) || modelBilledPerUse(provider, model);
}

/** The backup as it can run now, on the listed login or on one its pool prefers. */
function withRoom(
  input: UsageBackupInput,
  backup: ModelSelection,
  onlyCurrent: boolean,
): ModelSelection | null {
  const { accounts, providers, runtimeMode, nowMs } = input;
  const wordsOnly = input.withPicture
    ? providers.filter((provider) => takesNoPictures(provider, backup.model))
    : [];
  const excluded = [...usedLogins(input), ...wordsOnly.map(({ instanceId }) => instanceId)];
  // An included login keeps its caps, and its pool picks the soonest reset.
  if (included(accounts, backup.instanceId)) {
    const selected = selectUsageAccount({
      accounts,
      providers,
      selection: backup,
      excluded,
      onlyCurrent,
      automaticDestination: true,
      runtimeMode,
      nowMs,
    });
    if (selected.kind !== "selected") return null;
    const chosen = onlyProvider(providers, selected.instanceId);
    return chosen && !mayBill(chosen, backup.model)
      ? { ...backup, instanceId: selected.instanceId }
      : null;
  }
  const target = onlyProvider(providers, backup.instanceId);
  if (
    !target ||
    excluded.includes(backup.instanceId) ||
    mayBill(target, backup.model) ||
    mayShareCap(target, accounts, providers)
  ) {
    return null;
  }
  return backupModelHasRoom(target, backup, runtimeMode, nowMs) ? backup : null;
}

/** The first listed backup with room, or null when the chat should stay where it is. */
export function selectUsageBackup(input: UsageBackupInput): ModelSelection | null {
  const { backups, providers, current } = input;
  if (!mayLeave(input)) return null;
  const source = onlyProvider(providers, current);
  for (const backup of backups) {
    const listed = onlyProvider(providers, backup.instanceId);
    // Logins that share this chat's history are the account pool's to choose from.
    if (backup.instanceId === current || sharesUsageHistory(source, listed)) continue;
    const ready = withRoom(input, backup, false);
    if (ready) return ready;
  }
  return null;
}

/** The backup a pick came from: listed itself, or an included login of the listed one's pool. */
export function listedBackup(
  { accounts, backups, providers }: Pick<UsageBackupLists, "accounts" | "backups" | "providers">,
  target: ModelSelection,
): ModelSelection | undefined {
  return backups.find(
    (backup) =>
      // The message box adds the model's default settings to its pick, so those don't count.
      backup.model === target.model &&
      (backup.instanceId === target.instanceId ||
        (included(accounts, backup.instanceId) &&
          included(accounts, target.instanceId) &&
          sharesUsageHistory(
            onlyProvider(providers, backup.instanceId),
            onlyProvider(providers, target.instanceId),
          ))),
  );
}

/** Recheck a prepared backup before its first message, without choosing another. */
export function usageBackupReady(input: UsageBackupInput, target: ModelSelection): boolean {
  return (
    mayLeave(input) &&
    listedBackup(input, target) !== undefined &&
    withRoom(input, target, true) !== null
  );
}

/** Whether the chat's latest turn came after its move to a backup and holds a message. */
export function turnSinceSwitch(
  move: Pick<MessageAgentModel, "automaticSwitchAfterTurn" | "automaticSwitchRefusedTurns">,
  latestTurn: { readonly turnId: TurnId } | null | undefined,
): boolean {
  return (
    latestTurn != null &&
    latestTurn.turnId !== move.automaticSwitchAfterTurn &&
    !move.automaticSwitchRefusedTurns?.includes(latestTurn.turnId)
  );
}

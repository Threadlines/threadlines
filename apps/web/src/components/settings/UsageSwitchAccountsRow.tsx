import type { ServerProvider, UsageSwitchAccount } from "@threadlines/contracts";
import * as Equal from "effect/Equal";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { updateSettingsAndPersist, useSettings } from "../../hooks/useSettings";
import { useServerProviders } from "../../rpc/serverState";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsGroup, SettingsRow } from "./settingsLayout";
import {
  accountDrafts,
  accountError,
  draftHasCaps,
  refreshAccountDrafts,
  type AccountDraft,
  selectedAccounts,
} from "./usageSwitchDraft";

export function UsageSwitchAccountsRow() {
  const accounts = useSettings((settings) => settings.usageSwitchAccounts);
  const providers = useServerProviders();
  return (
    <UsageSwitchAccountsControl
      accounts={accounts}
      providers={providers}
      save={(usageSwitchAccounts) =>
        updateSettingsAndPersist({ usageSwitchAccounts }, { optimistic: false })
      }
    />
  );
}

export function UsageSwitchAccountsControl({
  accounts,
  providers,
  save,
}: {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly providers: readonly ServerProvider[];
  readonly save: (accounts: UsageSwitchAccount[]) => Promise<void>;
}) {
  const [editor, setEditor] = useState<{
    initial: readonly UsageSwitchAccount[];
    drafts: readonly AccountDraft[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isOpen = editor !== null;
  useEffect(() => {
    if (!isOpen) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [isOpen]);
  const drafts = useMemo(
    () => (editor ? refreshAccountDrafts(editor.drafts, providers, nowMs) : []),
    [editor, providers, nowMs],
  );
  const changedElsewhere = editor !== null && !Equal.equals(editor.initial, accounts);
  const invalid = drafts.some((draft) => accountError(draft, drafts) !== null);

  async function submit() {
    if (saving || invalid || changedElsewhere || !editor) return;
    setSaving(true);
    setFailed(false);
    try {
      await save(selectedAccounts(drafts));
      setEditor(null);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsRow
      place="threads.usageSwitchAccounts"
      status={
        accounts.length === 0
          ? "Off"
          : accounts.length === 1
            ? "Caps apply to one account. Choose another to enable switching."
            : `${accounts.length} accounts selected`
      }
      control={
        <Dialog
          open={editor !== null}
          onOpenChange={(open) => {
            if (saving) return;
            setFailed(false);
            setEditor(
              open
                ? { initial: accounts, drafts: accountDrafts(providers, accounts, Date.now()) }
                : null,
            );
          }}
        >
          <DialogTrigger render={<Button variant="outline" size="sm" />}>
            Choose accounts
          </DialogTrigger>
          <DialogPopup showCloseButton={!saving}>
            <DialogHeader>
              <DialogTitle className="pe-6">Switch accounts automatically</DialogTitle>
              <DialogDescription>
                Threadlines uses the available account whose weekly quota resets soonest, keeping
                the same provider, model, and chat history.
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-3 text-[13px]">
              {drafts.length === 0 ? (
                <p>
                  Add another Claude or Codex account sharing chat history in Settings › Providers.
                </p>
              ) : (
                <>
                  <SettingsGroup>
                    {drafts.map((draft) => (
                      <AccountRow
                        key={draft.instanceId}
                        draft={draft}
                        allDrafts={drafts}
                        disabled={saving || changedElsewhere}
                        change={(patch) => {
                          if (!editor) return;
                          setEditor({
                            ...editor,
                            drafts: drafts.map((item) =>
                              item.instanceId === draft.instanceId ? { ...item, ...patch } : item,
                            ),
                          });
                        }}
                      />
                    ))}
                  </SettingsGroup>
                  <p className="text-muted-foreground">
                    Accounts with reserve caps wait for a fresh usage reading before sending.
                    Uncapped accounts stay usable on your chosen account if readings are temporarily
                    unavailable.
                  </p>
                </>
              )}
              {changedElsewhere && !saving ? (
                <p role="alert">
                  Settings changed elsewhere. Reopen this dialog to see the latest choices.
                </p>
              ) : failed ? (
                <p role="alert">Your account choices could not be saved. Please try again.</p>
              ) : null}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={saving} onClick={() => setEditor(null)}>
                {drafts.length === 0 ? "Close" : "Cancel"}
              </Button>
              {drafts.length > 0 ? (
                <Button
                  disabled={saving || invalid || changedElsewhere}
                  onClick={() => void submit()}
                >
                  {saving ? "Saving…" : "Save"}
                </Button>
              ) : null}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      }
    />
  );
}

function capSummaryLabel(draft: AccountDraft): string {
  const parts: string[] = [];
  if (draft.cap !== "100") parts.push(`${draft.cap}% account`);
  for (const family of draft.families) {
    if (family.name.trim()) parts.push(`${family.name.trim()} ${family.cap}%`);
  }
  return parts.length > 0 ? parts.join(", ") : "None";
}

function AccountRow({
  draft,
  allDrafts,
  disabled,
  change,
}: {
  readonly draft: AccountDraft;
  readonly allDrafts: readonly AccountDraft[];
  readonly disabled: boolean;
  readonly change: (patch: Partial<AccountDraft>) => void;
}) {
  const { name, disambiguator, subtitle, availableScopes, families } = draft;
  const [capsExpanded, setCapsExpanded] = useState(() => draftHasCaps(draft));
  const error = accountError(draft, allDrafts);
  const usedScopeKeys = new Set(families.map((f) => f.name.trim().toLowerCase()));
  const nextUnusedScope = availableScopes.find((scope) => !usedScopeKeys.has(scope.toLowerCase()));
  const canAddModelCap = nextUnusedScope !== undefined;

  return (
    <SettingsRow
      title={
        <span className="wrap-anywhere">
          {name}
          {disambiguator ? (
            <span className="ms-1.5 text-xs font-normal text-muted-foreground">
              ({disambiguator})
            </span>
          ) : null}
        </span>
      }
      description={<span className="wrap-anywhere">{subtitle}</span>}
      control={
        <Switch
          aria-label={`Include ${name}${disambiguator ? ` (${disambiguator})` : ""}`}
          checked={draft.selected}
          disabled={disabled}
          onCheckedChange={(selected) => change({ selected })}
        />
      }
    >
      {draft.selected ? (
        <div className="min-w-0 space-y-2 py-2">
          <button
            type="button"
            disabled={disabled}
            aria-expanded={capsExpanded}
            onClick={() => setCapsExpanded((open) => !open)}
            className="flex w-full items-center justify-between gap-2 text-left text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <span className="inline-flex items-center gap-1 font-medium">
              {capsExpanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              Reserve caps
            </span>
            <span className="truncate">{capSummaryLabel(draft)}</span>
          </button>
          {capsExpanded ? (
            <fieldset
              disabled={disabled}
              aria-label={`Limits for ${name}`}
              className="min-w-0 space-y-2.5 pt-1"
            >
              <div className="grid grid-cols-2 items-end gap-2">
                <label className="flex min-w-0 flex-col gap-1">
                  Account cap (%)
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={100}
                    value={draft.cap}
                    onChange={(event) => change({ cap: event.currentTarget.value })}
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1">
                  Lift caps early (hours)
                  <Input
                    size="sm"
                    type="number"
                    min={0}
                    max={24}
                    value={draft.hours}
                    onChange={(event) => change({ hours: event.currentTarget.value })}
                  />
                </label>
              </div>
              {families.map((family, index) => {
                const update = (next: typeof family) =>
                  change({ families: families.map((item, at) => (at === index ? next : item)) });
                const currentKey = family.name.trim().toLowerCase();
                const scopeOptions = [
                  ...(family.name.trim() &&
                  !availableScopes.some((scope) => scope.toLowerCase() === currentKey)
                    ? [family.name.trim()]
                    : []),
                  ...availableScopes.filter(
                    (scope) =>
                      scope.toLowerCase() === currentKey || !usedScopeKeys.has(scope.toLowerCase()),
                  ),
                ];
                return (
                  <div key={family.id} className="flex items-end gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="text-[13px]">Model family</span>
                      <Select
                        value={family.name || null}
                        disabled={disabled}
                        onValueChange={(value) => {
                          if (value !== null) update({ ...family, name: value });
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={`Model family ${index + 1}`}>
                          <SelectValue placeholder="Choose model family">
                            {family.name || "Choose model family"}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false}>
                          {scopeOptions.map((scope) => (
                            <SelectItem key={scope} value={scope}>
                              {scope}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    <label className="flex w-24 flex-col gap-1">
                      Model cap (%)
                      <Input
                        size="sm"
                        type="number"
                        min={1}
                        max={100}
                        value={family.cap}
                        onChange={(event) => update({ ...family, cap: event.currentTarget.value })}
                      />
                    </label>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove model cap ${index + 1}`}
                      onClick={() => change({ families: families.filter((_, at) => at !== index) })}
                    >
                      <XIcon />
                    </Button>
                  </div>
                );
              })}
              {availableScopes.length > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || !canAddModelCap}
                  onClick={() => {
                    if (!nextUnusedScope) return;
                    change({
                      families: [
                        ...families,
                        { id: crypto.randomUUID(), name: nextUnusedScope, cap: "90" },
                      ],
                    });
                  }}
                >
                  <PlusIcon /> Add model cap
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">
                  This account does not report separate model-family limits.
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                Use 100% for no cap. Caps lift 5 hours before each weekly reset by default, or set
                hours to 0 to hold until reset.
              </p>
            </fieldset>
          ) : null}
          {error && (
            <p role="alert" className="text-destructive-foreground">
              {error}
            </p>
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}

import type { ServerProvider, UsageSwitchAccount } from "@threadlines/contracts";
import * as Equal from "effect/Equal";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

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
import { Switch } from "../ui/switch";
import { SettingsGroup, SettingsRow } from "./settingsLayout";
import {
  accountDrafts,
  accountError,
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
  const drafts = editor?.drafts ?? [];
  const changedElsewhere = editor !== null && !Equal.equals(editor.initial, accounts);
  const invalid = drafts.some((draft) => accountError(draft) !== null);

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
              open ? { initial: accounts, drafts: accountDrafts(providers, accounts) } : null,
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
                Threadlines uses the available account with the earliest weekly reset. Switching
                keeps the same provider, model and chat history.
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-3 text-[13px]">
              {drafts.length === 0 ? (
                <p>Add another account that shares chat history in Settings › Providers.</p>
              ) : (
                <>
                  <p className="text-muted-foreground">
                    Use 100% for the full quota. Each cap lifts 5 hours before its weekly reset by
                    default. Set hours to 0 to keep the cap until reset.
                  </p>
                  <SettingsGroup>
                    {drafts.map((draft) => (
                      <AccountRow
                        key={draft.instanceId}
                        draft={draft}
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
                    Each selected account needs a fresh usage reading to send, even if you select
                    only one. Provider limits and separate reserve hooks still apply.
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

function AccountRow({
  draft,
  disabled,
  change,
}: {
  readonly draft: AccountDraft;
  readonly disabled: boolean;
  readonly change: (patch: Partial<AccountDraft>) => void;
}) {
  const { name, instanceId, families } = draft;
  const error = accountError(draft);
  return (
    <SettingsRow
      title={<span className="wrap-anywhere">{name}</span>}
      description={
        <span className="wrap-anywhere">
          {instanceId}
          {draft.note ? ` · ${draft.note}` : ""}
        </span>
      }
      control={
        <Switch
          aria-label={`Include ${name} (${instanceId})`}
          checked={draft.selected}
          disabled={disabled}
          onCheckedChange={(selected) => change({ selected })}
        />
      }
    >
      {draft.selected ? (
        <fieldset
          disabled={disabled}
          aria-label={`Limits for ${name}`}
          className="min-w-0 space-y-2 py-2.5"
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
            return (
              <div key={family.id} className="flex items-end gap-2">
                <label className="flex min-w-0 flex-1 flex-col gap-1">
                  Model family
                  <Input
                    size="sm"
                    placeholder="Fable"
                    value={family.name}
                    onChange={(event) => update({ ...family, name: event.currentTarget.value })}
                  />
                </label>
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
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              change({ families: [...families, { id: crypto.randomUUID(), name: "", cap: "100" }] })
            }
          >
            <PlusIcon /> Add model cap
          </Button>
          {error && (
            <p role="alert" className="text-destructive-foreground">
              {error}
            </p>
          )}
        </fieldset>
      ) : null}
    </SettingsRow>
  );
}

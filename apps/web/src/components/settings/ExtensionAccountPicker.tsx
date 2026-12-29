import type { ProviderExtensionProviderInventory } from "@threadlines/contracts";
import { useState } from "react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type Providers = ReadonlyArray<ProviderExtensionProviderInventory>;

/**
 * The account a form on the Plugins page saves to. It starts on the first one, and from then on
 * only the user changes it: the list empties while its computer is away and can come back without
 * that account, and what was typed for one account must never be saved to another.
 */
export function useAccountChoice(open: boolean, providers: Providers) {
  const first = String(providers[0]?.instanceId ?? "");
  const [id, setId] = useState("");
  const [wasOpen, setWasOpen] = useState(false);
  // Adjusting state while rendering, so a form never shows the account from its last opening.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setId(first);
  } else if (open && id === "" && first !== "") {
    setId(first);
  }
  return {
    id,
    setId,
    /** Null while there is no such account to save to. */
    account: providers.find((provider) => String(provider.instanceId) === id) ?? null,
  };
}

function accountLabel(provider: ProviderExtensionProviderInventory): string {
  return provider.displayName ?? (provider.driver === "claudeAgent" ? "Claude" : provider.driver);
}

export function ExtensionAccountPicker({
  label,
  providers,
  choice: { id, setId, account },
}: {
  label: "Account" | "Provider";
  providers: Providers;
  choice: ReturnType<typeof useAccountChoice>;
}) {
  // A single account needs no picking, unless the form was filled in for one that is gone.
  if (providers.length === 0 || (providers.length === 1 && account)) return null;
  return (
    <label className="block space-y-1">
      <span className="text-[11.5px] font-medium text-muted-foreground">{label}</span>
      <Select value={account ? id : null} onValueChange={(value) => setId(String(value))}>
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue>
            {account
              ? accountLabel(account)
              : label === "Account"
                ? "Choose an account"
                : "Choose a provider"}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {providers.map((provider) => (
            <SelectItem key={provider.instanceId} value={String(provider.instanceId)}>
              {accountLabel(provider)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}

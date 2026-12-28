/**
 * Which agent updates the user has put away, per agent and version. Kept in
 * this device's settings, so a restart keeps them; versions before that kept
 * them in the page's own storage, which is still read.
 */
import * as Schema from "effect/Schema";
import { useCallback, useMemo } from "react";

import {
  getClientSettings,
  updateClientSettingsAndPersist,
  useClientSettingsHydrated,
  useSettings,
} from "./hooks/useSettings";
import { getLocalStorageItemWithLegacyKeys } from "./hooks/useLocalStorage";

const PAGE_STORAGE_KEY = "threadlines:provider-update-dismissals:v1";
const LEGACY_PAGE_STORAGE_KEYS = ["t3code:provider-update-dismissals:v1"] as const;
const PageStorageSchema = Schema.Struct({ keys: Schema.Array(Schema.String) });

/** One stored entry could name several agents: "codex:1.2.0|cursor:3.0.0". */
function readPageStorage(): ReadonlyArray<string> {
  try {
    const stored = getLocalStorageItemWithLegacyKeys(
      PAGE_STORAGE_KEY,
      LEGACY_PAGE_STORAGE_KEYS,
      PageStorageSchema,
    );
    return stored?.keys.flatMap((key) => key.split("|")) ?? [];
  } catch {
    return [];
  }
}

/** The agent a key is about: all of it but the version at its end. */
const agentOf = (key: string) => key.slice(0, key.lastIndexOf(":"));

export function useDismissedProviderUpdates(): {
  /** Null until this device's settings are read. */
  readonly dismissed: ReadonlySet<string> | null;
  readonly dismiss: (candidateKeys: ReadonlyArray<string>) => void;
} {
  const hydrated = useClientSettingsHydrated();
  const stored = useSettings((settings) => settings.dismissedAgentUpdates);
  const dismissed = useMemo(
    () => (hydrated ? new Set([...readPageStorage(), ...(stored ?? [])]) : null),
    [hydrated, stored],
  );
  const dismiss = useCallback((candidateKeys: ReadonlyArray<string>) => {
    const agents = new Set(candidateKeys.map(agentOf));
    const others = (getClientSettings().dismissedAgentUpdates ?? []).filter(
      (key) => !agents.has(agentOf(key)),
    );
    // Not saved: it still holds until the app closes.
    void updateClientSettingsAndPersist({
      dismissedAgentUpdates: [...others, ...candidateKeys],
    }).catch(() => {});
  }, []);
  return { dismissed, dismiss };
}

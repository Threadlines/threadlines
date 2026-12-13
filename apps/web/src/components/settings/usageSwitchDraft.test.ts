import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountDrafts,
  accountError,
  refreshAccountDrafts,
  type AccountDraft,
  selectedAccounts,
} from "./usageSwitchDraft";

const saved = {
  instanceId: ProviderInstanceId.make("simulated"),
  capPercent: 75,
  releaseHours: 0,
  modelCaps: { Fable: 80, Opus: 60 },
};
const [draft] = accountDrafts([], [saved]);

describe("automatic switching drafts", () => {
  it("round-trips settings for a missing account until it is explicitly removed", () => {
    expect(draft).toMatchObject({ selected: true, hours: "0", disambiguator: "simulated" });
    expect(selectedAccounts([draft!])).toEqual([saved]);
    expect(selectedAccounts([{ ...draft!, selected: false }])).toEqual([]);
  });

  it("accepts inclusive bounds and rejects empty, fractional, out-of-range, and duplicate-login values", () => {
    const error = (fields: Partial<AccountDraft>) => accountError({ ...draft!, ...fields });
    expect(error({ cap: "1", hours: "0" })).toBeNull();
    expect(error({ cap: "100", hours: "24" })).toBeNull();
    for (const cap of ["", "0", "101", "50.5", "1e1"]) {
      expect(error({ cap })).not.toBeNull();
      expect(error({ families: [{ id: "test", name: "Fable", cap }] })).not.toBeNull();
    }
    for (const hours of ["", "-1", "25", "0.5"]) expect(error({ hours })).not.toBeNull();
    expect(error({ selected: false, hours: "" })).toBeNull();

    const makeSnapshot = (id: string, email: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      displayName: id,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email },
      continuation: { groupKey: "shared" },
      checkedAt: new Date(0).toISOString(),
      models: [],
      skills: [],
      slashCommands: [],
    });
    const dupes = accountDrafts(
      [makeSnapshot("first", "same@example.com"), makeSnapshot("second", "SAME@example.com")],
      [
        { instanceId: ProviderInstanceId.make("first") },
        { instanceId: ProviderInstanceId.make("second") },
      ],
    );
    expect(accountError(dupes[0]!, dupes)).toMatch(/same login/i);

    // Live provider refreshes update duplicate-login detection and scopes while preserving edits.
    const initial = accountDrafts(
      [makeSnapshot("first", "one@example.com"), makeSnapshot("second", "two@example.com")],
      [{ instanceId: ProviderInstanceId.make("first"), capPercent: 85 }],
    );
    const edited = initial.map((item) => ({ ...item, selected: true, cap: "70" }));
    const refreshed = refreshAccountDrafts(edited, [
      makeSnapshot("first", "same@example.com"),
      makeSnapshot("second", "same@example.com"),
    ]);
    expect(refreshed.map((item) => item.cap)).toEqual(["70", "70"]);
    expect(accountError(refreshed[0]!, refreshed)).toMatch(/same login/i);
  });
});

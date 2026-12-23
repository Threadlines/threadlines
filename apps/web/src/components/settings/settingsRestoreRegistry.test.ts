import { DEFAULT_UNIFIED_SETTINGS, ProviderInstanceId } from "@threadlines/contracts";
import { APP_PLACES, placeById, placePage } from "@threadlines/shared/appPlaces";
import { describe, expect, it } from "vitest";

import {
  SETTINGS_RESTORE_ENTRIES,
  SETTINGS_RESTORE_EXCLUDED_PLACES,
  SETTINGS_RESTORE_PAGE_IDS,
  settingsRestoreEntriesForPage,
} from "./settingsRestoreRegistry";

describe("settings restore registry", () => {
  it("gives Restore defaults to exactly five pages", () => {
    expect([...SETTINGS_RESTORE_PAGE_IDS].toSorted()).toEqual([
      "settings.abilities",
      "settings.appearance",
      "settings.browser",
      "settings.general",
      "settings.threads",
    ]);
    expect(settingsRestoreEntriesForPage("settings.general")).toHaveLength(15);
    expect(settingsRestoreEntriesForPage("settings.appearance")).toHaveLength(4);
    expect(settingsRestoreEntriesForPage("settings.browser")).toHaveLength(4);
    expect(settingsRestoreEntriesForPage("settings.threads")).toHaveLength(20);
    expect(settingsRestoreEntriesForPage("settings.abilities")).toHaveLength(8);
  });

  it.each([
    {
      id: "threads.usageSwitchAccounts",
      chosen: {
        usageSwitchAccounts: [{ instanceId: ProviderInstanceId.make("example"), capPercent: 90 }],
      },
      restored: { usageSwitchAccounts: [] },
    },
    {
      id: "threads.usageSwitchBackups",
      chosen: {
        usageSwitchBackups: [{ instanceId: ProviderInstanceId.make("example"), model: "model" }],
      },
      restored: { usageSwitchBackups: [] },
    },
  ] as const)("leaves $id to the user and clears it on restore", ({ id, chosen, restored }) => {
    expect(placeById(id)).toHaveProperty("widensAgents", true);
    expect(placeById(id)).not.toHaveProperty("edit");
    const entry = settingsRestoreEntriesForPage("settings.threads").find((row) => row.home === id);
    const state = { settings: DEFAULT_UNIFIED_SETTINGS, themeIsDefault: true };
    expect(entry?.changed(state)).toBe(false);
    expect(entry?.changed({ ...state, settings: { ...state.settings, ...chosen } })).toBe(true);
    expect(entry?.patch).toEqual(restored);
  });

  it("covers or excludes every row on a page with the button", () => {
    const covered = new Set<string>([
      ...SETTINGS_RESTORE_ENTRIES.flatMap((entry) => [entry.home, ...(entry.alsoCovers ?? [])]),
      ...SETTINGS_RESTORE_EXCLUDED_PLACES,
    ]);
    const missing = APP_PLACES.filter(
      (place) =>
        place.kind === "row" &&
        SETTINGS_RESTORE_PAGE_IDS.has(placePage(place.id).id) &&
        !covered.has(place.id),
    ).map((place) => place.id);
    expect(missing).toEqual([]);
  });

  it("resets Sending while an agent works on General", () => {
    const entry = SETTINGS_RESTORE_ENTRIES.find((each) => each.home === "general.followUpDelivery");
    expect(entry?.patch).toEqual({ followUpDelivery: "steer" });
    expect(placePage("general.followUpDelivery").id).toBe("settings.general");
  });
});

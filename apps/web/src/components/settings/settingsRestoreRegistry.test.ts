import { APP_PLACES, placePage } from "@threadlines/shared/appPlaces";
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
    expect(settingsRestoreEntriesForPage("settings.general")).toHaveLength(14);
    expect(settingsRestoreEntriesForPage("settings.appearance")).toHaveLength(4);
    expect(settingsRestoreEntriesForPage("settings.browser")).toHaveLength(4);
    expect(settingsRestoreEntriesForPage("settings.threads")).toHaveLength(18);
    expect(settingsRestoreEntriesForPage("settings.abilities")).toHaveLength(8);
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

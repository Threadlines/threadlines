import { APP_PLACES, placeRoute } from "@threadlines/shared/appPlaces";
import { describe, expect, it } from "vite-plus/test";

import {
  placeShown,
  STATIC_SIGNALS,
  type SettingsPlaceSearchId,
} from "./settingsPlaceAvailability";
import { isHostedStaticSettingsSectionPath } from "./settingsPaths";

const SETTINGS_PLACE_IDS = APP_PLACES.map((place) => place.id).filter((id) =>
  placeRoute(id).to.startsWith("/settings/"),
) as ReadonlyArray<SettingsPlaceSearchId>;

describe("settings places on the phone", () => {
  it("shows the phone only places on pages the phone app opens", () => {
    // Every other fact on, so only the phone rule can hide a place.
    const phone = { ...STATIC_SIGNALS, phone: true };
    const offPhonePages = SETTINGS_PLACE_IDS.filter(
      (id) => placeShown(phone, id) && !isHostedStaticSettingsSectionPath(placeRoute(id).to),
    );
    expect(offPhonePages).toEqual([]);
    expect(placeShown(phone, "settings.alerts" as SettingsPlaceSearchId)).toBe(true);
    expect(placeShown(phone, "settings.diagnostics" as SettingsPlaceSearchId)).toBe(false);
    expect(placeShown(phone, "settings.keybindings" as SettingsPlaceSearchId)).toBe(false);
    expect(placeShown(phone, "general.numberedLists")).toBe(false);
  });
});

describe("Computer & Chrome settings", () => {
  it("only shows approval options for enabled tools on the selected computer", () => {
    const mac = { ...STATIC_SIGNALS, appApprovalsEnabled: true, chromeApprovalsEnabled: false };
    expect(placeShown(mac, "computer.macApprovals")).toBe(true);
    expect(placeShown(mac, "computer.windowsApprovals")).toBe(false);
    expect(placeShown(mac, "computer.chromeApprovals")).toBe(false);
    const pc = {
      ...mac,
      computerControl: "windows" as const,
      windowsAppInspection: true,
      chromeApprovalsEnabled: true,
    };
    expect(placeShown(pc, "computer.windowsApprovals")).toBe(true);
    expect(placeShown(pc, "computer.macApprovals")).toBe(false);
    expect(placeShown(pc, "computer.chromeApprovals")).toBe(true);
    expect(placeShown({ ...pc, appApprovalsEnabled: false }, "computer.windowsApprovals")).toBe(
      false,
    );
  });

  it("keeps Mac app permissions out of Windows search", () => {
    const windows = { ...STATIC_SIGNALS, computerControl: "windows" as const };
    expect(placeShown(windows, "settings.computer")).toBe(true);
    expect(placeShown(windows, "computer.enableChrome")).toBe(true);
    expect(placeShown(windows, "computer.enableWindows")).toBe(false);
    expect(placeShown({ ...windows, windowsAppInspection: true }, "computer.enableWindows")).toBe(
      true,
    );
    const launch = "computer.enableWindowsLaunch";
    const capable = { ...windows, windowsAppLaunch: true };
    expect(placeShown(capable, launch)).toBe(false);
    expect(placeShown({ ...capable, windowsAppInspection: true }, launch)).toBe(true);
    expect(placeShown({ ...windows, windowsAppInspection: true }, launch)).toBe(false);
    expect(
      placeShown({ ...capable, windowsAppInspection: true, computerControl: "darwin" }, launch),
    ).toBe(false);
    const interaction = "computer.enableWindowsInteraction";
    expect(placeShown({ ...windows, windowsAppInspection: true }, interaction)).toBe(false);
    expect(placeShown({ ...windows, windowsAppInteraction: true }, interaction)).toBe(false);
    const both = { ...windows, windowsAppInspection: true, windowsAppInteraction: true };
    expect(placeShown(both, interaction)).toBe(true);
    const foreground = "computer.enableWindowsForeground";
    const ready = { ...both, windowsForegroundControl: true };
    expect(placeShown(ready, foreground)).toBe(true);
    expect(placeShown(both, foreground)).toBe(false);
    expect(placeShown({ ...ready, windowsAppInspection: false }, foreground)).toBe(false);
    expect(placeShown({ ...ready, windowsAppInteraction: false }, foreground)).toBe(false);
    expect(placeShown({ ...ready, computerControl: "darwin" }, foreground)).toBe(false);
    expect(placeShown({ ...both, computerControl: null }, interaction)).toBe(false);
    expect(placeShown(windows, "computer.enableMac")).toBe(false);
    expect(placeShown(windows, "computer.blocked")).toBe(false);
    expect(placeShown(windows, "computer.alwaysAllowed")).toBe(false);
  });

  it("hides the page and rows when control is unavailable", () => {
    const unsupported = { ...STATIC_SIGNALS, computerControl: null };
    expect(placeShown(unsupported, "settings.computer")).toBe(false);
    expect(placeShown(unsupported, "computer.enableChrome")).toBe(false);
    expect(placeShown(unsupported, "computer.enableMac")).toBe(false);
  });
});

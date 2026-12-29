/** The device must only make the change the person saw, even across a delayed claim or read. */
import {
  EnvironmentId,
  type SettingsThemeAction,
  type SettingsThemeEntry,
  THEME_FILE_FORMAT,
  type ThemeEntrySummary,
  type ThemeManifest,
} from "@threadlines/contracts";
import { themeActionValue } from "@threadlines/shared/settingsEdits";
import { themeContentHash } from "@threadlines/shared/themeManifestHash";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { getClientSettings } from "~/hooks/useSettings";
import { chooseTheme, readThemeState, rememberSystemPair } from "~/theme/themeStore";
import * as catalog from "~/themeLibrary/themeCatalog";
import { useThemeLibraryStore } from "~/themeLibrary/themeLibraryState";
import { checkDeviceChanges } from "./settingsChangeCard.logic";
import {
  applyReviewedTheme,
  deletionFallback,
  type ThemeReview,
  themeLibraryWait,
  themeReviewProblem,
} from "./settingsThemeAction";

const environmentId = EnvironmentId.make("test-computer");
const saved: SettingsThemeEntry = {
  kind: "library",
  entryId: "saved",
  name: "Dusk",
  base: "dark",
  hash: "c".repeat(64),
  revision: 3,
  revisedBy: environmentId,
};
const entry: ThemeEntrySummary = {
  ...saved,
  deleted: false,
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T00:00:00.000Z",
  background: "#0a1029",
  foreground: "#e7ecff",
  accent: "#2fd6b0",
  backdropMode: null,
  thumbnail: null,
};
const light = { kind: "starter", id: "meadow" } as const;
const dark = { kind: "builtin", id: "dark" } as const;
const meadow: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: "Meadow",
  base: "light",
  colors: {
    background: "#f6f9f1",
    foreground: "#1e2a1c",
    accent: "#3b742a",
    mutedForeground: "#505050",
    accentForeground: "#ffffff",
  },
};
const dusk: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: entry.name,
  base: entry.base,
  colors: {
    background: entry.background,
    foreground: entry.foreground,
    accent: entry.accent,
    mutedForeground: "#a5afce",
    accentForeground: "#0a1029",
  },
};

/** Give the approval, library and device the same content hash for Dusk. */
async function saveDusk() {
  const hash = await themeContentHash(dusk);
  useThemeLibraryStore.getState().put(environmentId, { entries: [{ ...entry, hash }] });
  return {
    theme: { ...saved, hash },
    side: { kind: "library", entryId: saved.entryId, name: saved.name, hash, environmentId },
  } as const;
}

function review(action: SettingsThemeAction): ThemeReview {
  const { committed, active, systemPair } = readThemeState();
  return {
    action,
    environmentId,
    committed,
    activeBase: active.base,
    systemPair,
    sync: getClientSettings().themeSameEverywhere,
  };
}

describe("a theme approval", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useThemeLibraryStore.setState({ byEnvironment: {} });
    rememberSystemPair(null);
    chooseTheme({ kind: "builtin", id: "system" });
  });

  it("rejects deletion alongside a computer setting before filtering device edits", () => {
    const deletion = { kind: "delete", theme: saved } as const;
    const changes = [
      { place: "appearance.themes", value: themeActionValue(deletion), themeAction: deletion },
      { place: "general.streamReplies", value: true, from: false },
    ] as const;

    const check = checkDeviceChanges({ changes }, { desktopApp: true, alerts: "off" });

    expect(check.kind).toBe("update");
  });

  it("refuses an old copy once another computer has a newer revision", () => {
    const card = review({ kind: "delete", theme: saved });
    const snapshots = {
      [environmentId]: { entries: [entry] },
      other: { entries: [{ ...entry, revision: 4, revisedBy: "other" }] },
    };

    const problem = themeReviewProblem(card, card, snapshots);

    expect(problem).toContain("new request");
  });

  it("waits until every connected computer has sent its library", () => {
    const other = EnvironmentId.make("other-computer");
    const deletion = { kind: "delete", theme: saved } as const;
    const pair = { kind: "pair", light, dark } as const;
    const wait = (action: SettingsThemeAction, reported: EnvironmentId[], hosted = false) =>
      themeLibraryWait({
        action,
        environmentId,
        followed: [environmentId, other],
        snapshots: Object.fromEntries(reported.map((id) => [id, { entries: [entry] }])),
        hosted,
      });

    expect(wait(pair, [])).toContain("this computer");
    expect(wait(deletion, [environmentId])).toContain("other computers");
    expect(wait(deletion, [environmentId, other])).toBeNull();
    // The hosted app never receives a library, so waiting for one would never end.
    expect(wait(pair, [], true)).toBeNull();
    expect(wait(deletion, [], true)).toContain("on your computer");
  });

  it("requires a fresh approval when the scope switches from local to synced", () => {
    const card = { ...review({ kind: "pair", light, dark }), sync: false };

    const problem = themeReviewProblem(card, { ...card, sync: true }, {});

    expect(problem).toContain("new request");
  });

  it("commits and remembers Meadow and the verified library copy of Dusk", async () => {
    const { theme, side } = await saveDusk();
    const card = review({ kind: "pair", light, dark: theme });
    vi.spyOn(catalog, "loadPairManifests").mockResolvedValue({ light: meadow, dark: dusk });

    await applyReviewedTheme(card);

    const pair = { kind: "pair", light, dark: side };
    expect(readThemeState().committed).toEqual(pair);
    expect(readThemeState().systemPair).toEqual(pair);
  });

  it.each([
    { reason: "missing content", sides: { light: meadow } },
    {
      reason: "different colors",
      sides: { light: meadow, dark: { ...dusk, colors: { ...dusk.colors, accent: "#ffcc00" } } },
    },
    { reason: "wrong mode", sides: { light: { ...meadow, base: "dark" as const }, dark: dusk } },
  ])("keeps both old choices when a pair fails verification ($reason)", async ({ sides }) => {
    const { theme } = await saveDusk();
    const card = review({ kind: "pair", light, dark: theme });
    vi.spyOn(catalog, "loadPairManifests").mockResolvedValue(sides);

    const change = applyReviewedTheme(card);

    await expect(change).rejects.toThrow("load both themes");
    expect(readThemeState().committed).toBe(card.committed);
    expect(readThemeState().systemPair).toBe(card.systemPair);
  });

  it("keeps the user's own pick made while a pair was loading", async () => {
    const card = review({ kind: "pair", light, dark });
    vi.spyOn(catalog, "loadPairManifests").mockImplementation(async () => {
      chooseTheme(dark);
      return { light: meadow };
    });

    const change = applyReviewedTheme(card);

    await expect(change).rejects.toThrow("new request");
    expect(readThemeState().committed).toEqual(dark);
    expect(readThemeState().systemPair).toBeNull();
  });

  it("forgets a remembered pair when both built-ins are approved", async () => {
    rememberSystemPair({ kind: "pair", light, dark });
    chooseTheme(dark);
    const card = review({ kind: "pair", light: { kind: "builtin", id: "light" }, dark });

    await applyReviewedTheme(card);

    expect(readThemeState().committed).toEqual({ kind: "builtin", id: "system" });
    expect(readThemeState().systemPair).toBeNull();
  });

  it("returns to plain System when Dusk is deleted from the active Light/Dusk pair", async () => {
    const { theme, side } = await saveDusk();
    const builtinLight = { kind: "builtin", id: "light" } as const;
    chooseTheme({ kind: "pair", light: builtinLight, dark: side }, undefined, { dark: dusk });
    const card = review({ kind: "delete", theme });

    await applyReviewedTheme(card);

    expect(readThemeState().committed).toEqual({ kind: "builtin", id: "system" });
    expect(readThemeState().systemPair).toBeNull();
  });

  it("keeps Meadow when deleting the same Dusk entry picked on another computer", async () => {
    const { theme, side } = await saveDusk();
    const remote = { ...side, environmentId: EnvironmentId.make("other-computer") };
    chooseTheme({ kind: "pair", light, dark: remote }, undefined, { light: meadow, dark: dusk });
    const card = review({ kind: "delete", theme });

    await applyReviewedTheme(card);

    expect(readThemeState().committed).toEqual({ kind: "pair", light, dark });
    expect(readThemeState().systemPair).toEqual({ kind: "pair", light, dark });
  });

  it("keeps a new pick while removing Dusk from the remembered pair after deletion", async () => {
    const { theme, side } = await saveDusk();
    chooseTheme({ kind: "pair", light, dark: side }, undefined, { light: meadow, dark: dusk });
    const card = review({ kind: "delete", theme });
    chooseTheme(dark);

    await applyReviewedTheme(card);

    expect(readThemeState().committed).toEqual(dark);
    expect(readThemeState().systemPair).toEqual({ kind: "pair", light, dark });
  });

  it("cleans up the remembered pair but does not sync a fallback after a scope change", async () => {
    const { theme, side } = await saveDusk();
    chooseTheme({ kind: "pair", light, dark: side }, undefined, { light: meadow, dark: dusk });
    const card = review({ kind: "delete", theme });

    const result = applyReviewedTheme({ ...card, sync: !card.sync });

    await expect(result).rejects.toThrow("Check this device’s theme in Appearance");
    expect(readThemeState().committed).toBe(card.committed);
    expect(readThemeState().systemPair).toEqual({ kind: "pair", light, dark });
  });

  it("clears only the deleted side when its library event arrives before the answer", async () => {
    chooseTheme(dark);
    rememberSystemPair({ kind: "pair", light, dark: { ...saved, environmentId } });
    const card = review({ kind: "delete", theme: saved });
    useThemeLibraryStore.getState().put(environmentId, {
      entries: [{ ...entry, revision: 4, deleted: true }],
    });

    await applyReviewedTheme(card);

    expect(readThemeState().committed).toBe(dark);
    expect(readThemeState().systemPair).toEqual({ kind: "pair", light, dark });
  });

  it("previews the actual side being reset if the theme changed base since it was picked", () => {
    const card = review({ kind: "delete", theme: saved });
    const systemPair = { kind: "pair", light: { ...saved, environmentId }, dark } as const;

    const fallback = deletionFallback({ ...card, committed: systemPair, systemPair }, saved);

    expect(fallback.activeModes).toEqual(["light"]);
    expect(fallback.remembered).toEqual({ kind: "builtin", id: "system" });
  });

  it("separates a remembered side from the modes in use", () => {
    const card = review({ kind: "delete", theme: saved });
    const systemPair = { kind: "pair", light, dark: { ...saved, environmentId } } as const;

    const fallback = deletionFallback({ ...card, systemPair }, saved);

    expect(fallback.activeModes).toEqual([]);
    expect(fallback.active).toBeNull();
    expect(fallback.remembered).toEqual({ kind: "pair", light, dark });
  });

  it("uses the active copy's base and refuses if the fallback changes", () => {
    const card = {
      ...review({ kind: "delete", theme: saved }),
      committed: { ...saved, environmentId, hash: "e".repeat(64) },
      activeBase: "light" as const,
    };

    const fallback = deletionFallback(card, saved);
    const problem = themeReviewProblem(
      card,
      { ...card, activeBase: "dark" },
      { [environmentId]: { entries: [entry] } },
    );

    expect(fallback.active).toEqual({ kind: "builtin", id: "light" });
    expect(problem).toContain("new request");
  });

  it("leaves an active duplicate with the same name and content alone", () => {
    const card = review({ kind: "delete", theme: saved });
    const committed = { ...saved, environmentId, entryId: "duplicate" };

    const fallback = deletionFallback({ ...card, committed }, saved);

    expect(fallback).toEqual({ active: null, remembered: null, activeModes: [] });
  });
});

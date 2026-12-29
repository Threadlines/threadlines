/** Match ordinary switches by name and bind System pairs and deletions to exact themes. */
import type {
  SettingsThemeAction,
  SettingsThemeSide,
  ThemeBase,
  ThemeEntrySummary,
} from "@threadlines/contracts";
import { placePathLabel, THEME_LABELS } from "@threadlines/shared/appPlaces";
import type { CheckedEdit } from "@threadlines/shared/settingsEdits";
import { STARTER_THEMES } from "@threadlines/shared/themeStarters";

/** A retry should match the same names even if the provider changes case or whitespace. */
export const themeNameKey = (name: string): string => name.trim().toLowerCase();

/** Only saved entries can be deleted. A pair must be unambiguous across the whole picker. */
function resolveTheme(
  name: string,
  entries: ReadonlyArray<ThemeEntrySummary>,
  mode?: ThemeBase,
): SettingsThemeSide | string {
  const key = themeNameKey(name);
  const saved = entries.filter((entry) => !entry.deleted && themeNameKey(entry.name) === key);
  const starters = STARTER_THEMES.filter(({ manifest }) => themeNameKey(manifest.name) === key);
  const builtin = key === "light" || key === "dark" ? key : null;
  // Delete targets a saved copy even when it shares a name with a starter.
  const matches = saved.length + (mode ? starters.length + Number(builtin !== null) : 0);
  if (matches > 1 || (mode && key === "system")) {
    return "Use a unique theme name. If needed, rename the saved copy in Appearance first.";
  }
  const entry = saved[0];
  const starter = starters[0];
  const base = entry?.base ?? starter?.manifest.base ?? builtin;
  if (base === null) {
    return mode
      ? "No theme on this computer matches that name."
      : "No saved theme on this computer matches that name.";
  }
  if (mode !== undefined && base !== mode) return `Choose a ${mode} theme for ${mode} mode.`;

  // Only the revision and display identity belong on a card. Leave art and offer metadata out.
  if (entry !== undefined) {
    const { entryId, hash, revision, revisedBy } = entry;
    return { kind: "library", entryId, name: entry.name, hash, revision, revisedBy, base };
  }
  if (starter !== undefined) return { kind: "starter", id: starter.id };
  return { kind: "builtin", id: base };
}

/** Resolve both sides from one snapshot or refuse the whole request. */
export function resolveThemeAction(
  place: string,
  value: Readonly<Record<string, string>>,
  entries: ReadonlyArray<ThemeEntrySummary>,
): SettingsThemeAction | string {
  const keys = Object.keys(value);
  if (
    place === "appearance.systemThemes" &&
    keys.length === 2 &&
    typeof value.light === "string" &&
    typeof value.dark === "string"
  ) {
    const light = resolveTheme(value.light, entries, "light");
    if (typeof light === "string") return light;
    const dark = resolveTheme(value.dark, entries, "dark");
    if (typeof dark === "string") return dark;
    return { kind: "pair", light, dark };
  }
  if (
    place === "appearance.themes" &&
    keys.length === 1 &&
    typeof value.deleteSavedTheme === "string"
  ) {
    const theme = resolveTheme(value.deleteSavedTheme, entries);
    if (typeof theme === "string") return theme;
    if (theme.kind !== "library") return "Only a saved theme can be deleted.";
    return { kind: "delete", theme };
  }
  return "Use only light and dark for appearance.systemThemes or deleteSavedTheme for appearance.themes.";
}

/** Every name a theme change may use here, lowercased: built-in ids, starter ids and names, library names. */
export function themeNamesOffered(libraryNames: ReadonlyArray<string>): ReadonlySet<string> {
  return new Set(
    [
      ...Object.keys(THEME_LABELS),
      ...STARTER_THEMES.flatMap((starter) => [starter.id, starter.manifest.name]),
      ...libraryNames,
    ].map(themeNameKey),
  );
}

/** Why a request's theme changes can't be made here, for the agent; null when they can. */
export function themeChangesProblem(
  edits: ReadonlyArray<CheckedEdit>,
  libraryNames: ReadonlyArray<string>,
): string | null {
  const offered = themeNamesOffered(libraryNames);
  for (const { edit, place, value } of edits) {
    if (edit.control.kind !== "theme") continue;
    if (typeof value === "string" && offered.has(themeNameKey(value))) continue;
    const library =
      libraryNames.length > 0
        ? `, or one in the library: ${libraryNames.map((name) => `"${name}"`).join(", ")}`
        : "";
    return `${placePathLabel(place)}: there's no theme called "${String(value)}". Use "system", "light", "dark", a starter (${STARTER_THEMES.map((starter) => `"${starter.manifest.name}"`).join(", ")})${library}.`;
  }
  return null;
}

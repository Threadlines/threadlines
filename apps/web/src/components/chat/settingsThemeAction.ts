/** The exact themes and device choices behind a single settings approval. */
import type {
  EnvironmentId,
  SettingsThemeAction,
  SettingsThemeEntry,
  SettingsThemeSide,
  ThemeBase,
  ThemeEntrySummary,
  ThemeLibrarySnapshot,
} from "@threadlines/contracts";
import { themeEntryMatches } from "@threadlines/shared/settingsEdits";
import { compareThemeRevisions } from "@threadlines/shared/themeLibrary";
import { themeContentHash } from "@threadlines/shared/themeManifestHash";

import { getClientSettings } from "~/hooks/useSettings";
import { systemThemeChoice } from "~/theme/themeChoice";
import {
  adoptStoredThemeChoice,
  chooseTheme,
  readThemeState,
  rememberSystemPair,
  type ThemeChoice,
  type ThemePairSide,
} from "~/theme/themeStore";
import { loadPairManifests, pairWithout, sameThemeChoice } from "~/themeLibrary/themeCatalog";
import { useThemeLibraryStore } from "~/themeLibrary/themeLibraryState";

/** Hold the choices the card showed, even if another window changes them while it is open. */
export interface ThemeReview {
  readonly action: SettingsThemeAction;
  readonly environmentId: EnvironmentId;
  readonly committed: ThemeChoice;
  readonly activeBase: ThemeBase;
  readonly systemPair: Extract<ThemeChoice, { kind: "pair" }> | null;
  readonly sync: boolean;
}

export const STALE_THEME = "The theme or your settings changed. Ask the agent for a new request.";
export const THEME_TRIAL_RUNNING = "Finish trying the theme first.";
export const THEME_BYPASSED =
  "Open Threadlines without ?theme=default to review your saved choices.";
const WAITING_HERE = "Waiting for this computer’s theme library…";

/** The saved themes an action names. */
const savedThemes = (action: SettingsThemeAction): ReadonlyArray<SettingsThemeEntry> =>
  (action.kind === "delete" ? [action.theme] : [action.light, action.dark]).filter(
    (side) => side.kind === "library",
  );

/**
 * What the card still waits for before it can be reviewed. Any connected
 * computer can hold a newer copy of the theme, or the shared pick this device
 * is about to follow. The hosted app follows no libraries, so only a request
 * without saved themes can be approved there.
 */
export function themeLibraryWait(input: {
  readonly action: SettingsThemeAction;
  readonly environmentId: EnvironmentId;
  /** The connected computers that keep a theme library. */
  readonly followed: ReadonlyArray<EnvironmentId>;
  readonly snapshots: Readonly<Record<string, ThemeLibrarySnapshot>>;
  readonly hosted: boolean;
}): string | null {
  const { environmentId, followed, snapshots } = input;
  const needsLibrary = savedThemes(input.action).length > 0;
  if (input.hosted) {
    return needsLibrary
      ? "Saved themes aren't available here. Open this card in Threadlines on your computer."
      : null;
  }
  if (!snapshots[environmentId] && (needsLibrary || followed.includes(environmentId))) {
    return WAITING_HERE;
  }
  return followed.some((id) => !snapshots[id])
    ? "Waiting for your other computers’ theme libraries…"
    : null;
}

/** The thread's copy must still be current across the whole library. */
export function reviewedEntry(
  theme: SettingsThemeEntry,
  environmentId: EnvironmentId,
  snapshots: Readonly<Record<string, ThemeLibrarySnapshot>>,
  deleted = false,
) {
  const entry = snapshots[environmentId]?.entries.find((item) => item.entryId === theme.entryId);
  if (!entry) return null;
  // The deletion's library event can arrive before the successful answer.
  const matches = (item: ThemeEntrySummary) =>
    item.base === theme.base &&
    (themeEntryMatches(theme, item) ||
      (deleted &&
        item.deleted &&
        item.revisedBy === environmentId &&
        item.revision > theme.revision &&
        item.name === theme.name &&
        item.hash === theme.hash));
  if (!matches(entry)) return null;
  for (const snapshot of Object.values(snapshots)) {
    const copy = snapshot.entries.find((item) => item.entryId === theme.entryId);
    if (copy && compareThemeRevisions(copy, theme) >= 0 && !matches(copy)) return null;
  }
  return entry;
}

/** Check the rendered choices again at the click and immediately before committing. */
export function themeReviewProblem(
  review: ThemeReview,
  current: Pick<ThemeReview, "committed" | "activeBase" | "systemPair" | "sync">,
  snapshots: Readonly<Record<string, ThemeLibrarySnapshot>>,
): string | null {
  if (
    current.committed !== review.committed ||
    current.systemPair !== review.systemPair ||
    current.sync !== review.sync
  )
    return STALE_THEME;
  const { action, environmentId } = review;
  if (
    action.kind === "delete" &&
    review.committed.kind === "library" &&
    review.committed.entryId === action.theme.entryId &&
    current.activeBase !== review.activeBase
  ) {
    return STALE_THEME;
  }
  const targets = savedThemes(action);
  if (action.kind === "pair" && targets.length > 0 && !globalThis.crypto?.subtle) {
    return "Open this card over HTTPS or in the desktop app so Threadlines can verify the saved theme.";
  }
  for (const target of targets) {
    if (!snapshots[environmentId]) return WAITING_HERE;
    if (!reviewedEntry(target, environmentId, snapshots)) {
      return "This saved theme changed or isn't available here. Ask the agent for a new request.";
    }
  }
  return null;
}

/** Read the stores directly, including another window's choice before its storage event. */
export function currentThemeProblem(review: ThemeReview): string | null {
  adoptStoredThemeChoice();
  const { committed, active, systemPair, trial, bypass } = readThemeState();
  if (bypass) return THEME_BYPASSED;
  if (trial) return THEME_TRIAL_RUNNING;
  return themeReviewProblem(
    review,
    {
      committed,
      activeBase: active.base,
      systemPair,
      sync: getClientSettings().themeSameEverywhere,
    },
    useThemeLibraryStore.getState().byEnvironment,
  );
}

/** Store the approved identity, never resolving a name to a different theme. */
function localSide(side: SettingsThemeSide, environmentId: EnvironmentId): ThemePairSide {
  if (side.kind !== "library") return side;
  const { entryId, hash, name } = side;
  return { kind: "library", entryId, hash, name, environmentId };
}

/** Derive both the preview and the local fallback from the same two choices. */
export function deletionFallback(review: ThemeReview, theme: SettingsThemeEntry) {
  const target = localSide(theme, review.environmentId);
  const without = (choice: ThemeChoice | null): ThemeChoice | null => {
    if (choice === null) return null;
    if (choice.kind === "pair") {
      const rest = pairWithout(choice, target);
      return sameThemeChoice(choice, rest) ? null : rest;
    }
    return sameThemeChoice(choice, target) ? { kind: "builtin", id: review.activeBase } : null;
  };
  // The theme's base may have changed since it was picked. Only slots in
  // the current pair affect what this device displays.
  const activeModes = (["light", "dark"] as const).filter(
    (mode) => review.committed.kind === "pair" && sameThemeChoice(review.committed[mode], target),
  );
  return { active: without(review.committed), remembered: without(review.systemPair), activeModes };
}

/** The deletion already succeeded. Remove only its reference from the current pair. */
function finishDeletion(review: ThemeReview, theme: SettingsThemeEntry) {
  adoptStoredThemeChoice();
  const { committed, active, systemPair, trial, bypass } = readThemeState();
  const snapshots = useThemeLibraryStore.getState().byEnvironment;
  if (bypass || !reviewedEntry(theme, review.environmentId, snapshots, true)) {
    throw new Error("Check your theme in Appearance. The library couldn’t be verified here.");
  }
  const next = deletionFallback(
    { ...review, committed, systemPair, activeBase: active.base },
    theme,
  );
  // A delayed answer must not bring back a previous pick or start syncing a new one.
  const canSwitch =
    !trial &&
    committed === review.committed &&
    review.sync === getClientSettings().themeSameEverywhere &&
    (committed.kind === "pair" || active.base === review.activeBase);
  if (next.active && canSwitch) chooseTheme(next.active);
  // Committing a pair also writes the remembered pair. Restore any distinct choice.
  if (next.remembered || (canSwitch && next.active?.kind === "pair" && systemPair !== committed)) {
    const pair = next.remembered ?? systemPair;
    rememberSystemPair(pair?.kind === "pair" ? pair : null);
  }
  if (next.active && !canSwitch) {
    throw new Error(
      "Your settings changed during deletion. Check this device’s theme in Appearance.",
    );
  }
}

/** Apply only a successful claim. For Delete, the server already removed the reviewed entry. */
export async function applyReviewedTheme(review: ThemeReview): Promise<void> {
  const { action, environmentId } = review;
  if (action.kind === "delete") return finishDeletion(review, action.theme);
  const problem = currentThemeProblem(review);
  if (problem) throw new Error(problem);

  const choice = systemThemeChoice(
    localSide(action.light, environmentId),
    localSide(action.dark, environmentId),
  );
  if (choice.kind !== "pair") {
    // Plain System must also forget any pair saved while another theme was in use.
    rememberSystemPair(null);
    chooseTheme(choice);
    return;
  }
  // The picker tolerates unavailable sides. A card only approves the complete pair.
  const sides = await loadPairManifests(choice);
  for (const mode of ["light", "dark"] as const) {
    const side = choice[mode];
    if (side.kind === "builtin") continue;
    const manifest = sides[mode];
    if (
      !manifest ||
      manifest.base !== mode ||
      (side.kind === "library" && (await themeContentHash(manifest)) !== side.hash)
    ) {
      throw new Error("Couldn't load both themes. Ask the agent for a new request.");
    }
  }
  const changed = currentThemeProblem(review);
  if (changed) throw new Error(changed);
  chooseTheme(choice, undefined, sides);
}

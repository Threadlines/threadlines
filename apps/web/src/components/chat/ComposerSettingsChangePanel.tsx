import type {
  OrchestrationSettingsChangeRequest,
  ScopedThreadRef,
  ThemeLibrarySnapshot,
} from "@threadlines/contracts";
import { type PlaceId, placeById, placeHref } from "@threadlines/shared/appPlaces";
import { canonicalJson } from "@threadlines/shared/themeManifestHash";
import { memo, useEffect, useMemo, useState } from "react";

import { isElectron } from "~/env";
import { isHostedStaticApp } from "~/hostedPairing";

import {
  isPrimaryEnvironmentOnThisComputer,
  usePrimaryEnvironmentDescriptor,
} from "~/environments/primary";
import { useEnvironmentProviders } from "~/hooks/useEnvironmentProviders";
import {
  isClientSettingsHydrationSucceeded,
  useClientSettingsHydrated,
  useSettings,
} from "~/hooks/useSettings";
import {
  useActiveTheme,
  useSystemPair,
  useThemeBypass,
  useThemeChoice,
  useThemeLoading,
  useThemeTrial,
} from "~/theme/themeStore";
import { sameThemeChoice } from "~/theme/themeChoice";
import { choiceName } from "~/theme/themeStoreCore";
import { pairSideName, themeChoiceName, useThemeTiles } from "~/themeLibrary/themeCatalog";
import { useThemeEnvironments, useThemeLibraryStore } from "~/themeLibrary/themeLibraryState";
import { describeThisBrowser } from "~/relayDevice";
import { pushAlertsSupport, usePushAlertsStore } from "~/pushAlerts/pushAlerts";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { systemSides } from "../theme/ui/systemPairPick";
import { ThemePicture } from "../theme/ui/ThemeTileView";
import { Button } from "../ui/button";
import { PlaceLink } from "./PlaceLink";
import {
  checkDeviceChanges,
  settingsChangeDeviceLabel,
  settingsChangeLines,
} from "./settingsChangeCard.logic";
import { answerSettingsChange, pendingThemeReview } from "./settingsChangeClaims";
import {
  deletionFallback,
  reviewedEntry,
  STALE_THEME,
  THEME_BYPASSED,
  THEME_TRIAL_RUNNING,
  themeLibraryWait,
  themeReviewProblem,
  type ThemeReview,
} from "./settingsThemeAction";

/** The choices affected by this one action, including what other devices will follow. */
function ThemeActionPreview({
  review,
  snapshots,
}: {
  review: ThemeReview;
  snapshots: Readonly<Record<string, ThemeLibrarySnapshot>>;
}) {
  const { committed, systemPair, action, environmentId } = review;
  const { library } = useThemeTiles();
  // The hosted app keeps its pick to itself.
  const sync =
    review.sync && !isHostedStaticApp() ? (
      <p>This also changes the theme on devices with “Same theme on all my devices” turned on.</p>
    ) : null;
  if (action.kind === "pair") {
    // A synced System pick can differ from the pair this device would restore.
    const onSystem =
      committed.kind === "pair" || (committed.kind === "builtin" && committed.id === "system");
    const before = systemSides(onSystem ? committed : systemPair);
    return (
      <div className="space-y-1 text-sm wrap-anywhere" data-settings-change-value>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3">
          {(["light", "dark"] as const).map((mode) => {
            const side = action[mode];
            const current = before[mode];
            const oldName = pairSideName(current, library);
            const newName = side.kind === "library" ? side.name : choiceName(side);
            const sameCopy =
              current.kind === "library"
                ? side.kind === "library" &&
                  side.entryId === current.entryId &&
                  side.hash === current.hash
                : side.kind === current.kind && side.id === current.id;
            return (
              <div key={mode} className="contents">
                <dt className="text-muted-foreground">
                  {mode === "light" ? "Light mode" : "Dark mode"}
                </dt>
                <dd>
                  {oldName !== newName
                    ? `${oldName} → ${newName}`
                    : sameCopy
                      ? `Already ${newName}`
                      : `${newName} (different copy)`}
                </dd>
              </div>
            );
          })}
        </dl>
        <div className="text-xs text-muted-foreground">
          <p>
            {onSystem
              ? "System will keep following your computer’s light and dark modes."
              : `This device will switch from ${committed.kind === "library" ? pairSideName(committed, library) : choiceName(committed)} to System.`}
          </p>
          {onSystem && systemPair && !sameThemeChoice(systemPair, committed) ? (
            <p>
              This device remembers {pairSideName(systemPair.light, library)} and{" "}
              {pairSideName(systemPair.dark, library)}. It will remember the approved pair.
            </p>
          ) : null}
          {sync}
        </div>
      </div>
    );
  }

  const { theme } = action;
  const entry = reviewedEntry(theme, environmentId, snapshots);
  const { active, remembered, activeModes } = deletionFallback(review, theme);
  return (
    <div className="flex items-start gap-2.5" data-settings-change-value>
      {entry ? (
        <div
          data-theme-preview
          aria-hidden
          className="aspect-[5/3] h-9 shrink-0 overflow-hidden rounded-[var(--app-radius-control)] ring-1 ring-border"
        >
          <ThemePicture picture={{ swatch: entry, thumbnail: entry.thumbnail }} />
        </div>
      ) : null}
      <div className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
        <p className="text-sm font-medium text-foreground">{theme.name}</p>
        <p>This removes the theme from your library on every computer.</p>
        {active && committed.kind !== "pair" ? (
          <p>This device will switch to {choiceName(active)}.</p>
        ) : null}
        {activeModes.map((mode) => (
          <p key={mode}>
            System will use {mode === "light" ? "Light" : "Dark"} in {mode} mode.
          </p>
        ))}
        {remembered && systemPair && !sameThemeChoice(systemPair, committed) ? (
          <>
            {remembered.kind === "pair" ? (
              <p>
                This device will remember {pairSideName(remembered.light, library)} for light mode
                and {pairSideName(remembered.dark, library)} for dark mode.
              </p>
            ) : (
              <p>This device will clear its remembered System pair.</p>
            )}
            {!active ? <p>Your current theme will stay the same.</p> : null}
          </>
        ) : null}
        {active ? sync : null}
      </div>
    </div>
  );
}

/**
 * An agent asks to change settings (`settings_change`).
 * Docked above the message box like
 * the child-thread and scheduled-task cards: one line per setting, its name a
 * link to its row, what it is now and what it would be, and where it lands
 * (the thread's computer, or this device). Change makes them; Not now makes
 * none.
 */
export const ComposerSettingsChangePanel = memo(function ComposerSettingsChangePanel(props: {
  threadRef: ScopedThreadRef;
  request: OrchestrationSettingsChangeRequest;
}) {
  const { request, threadRef } = props;
  const [responding, setResponding] = useState(false);
  const settings = useSettings();
  const committed = useThemeChoice();
  const theme = themeChoiceName(committed);
  const computerLabel = useComputerLabel();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const providersOf = useEnvironmentProviders();
  const providers = providersOf(threadRef.environmentId);
  const alertKinds = usePushAlertsStore((state) => state.kinds);
  const alertsQuiet = usePushAlertsStore((state) => state.quietAtComputer);
  const alertsOn = usePushAlertsStore((state) => state.enabled && state.permission === "granted");

  // Device values are this app's, read live; computer ones are what the
  // computer had when the agent asked.
  const lines = useMemo(
    () =>
      settingsChangeLines(
        request,
        (placeId: PlaceId) => {
          const edit = placeById(placeId).edit;
          if (edit === undefined || edit.lands !== "device") return undefined;
          if (!("store" in edit)) return edit.read(settings);
          if (edit.store === "theme") return theme;
          return edit.alert === "quietAtComputer" ? alertsQuiet : alertKinds[edit.alert];
        },
        providers,
      ),
    [alertKinds, alertsQuiet, providers, request, settings, theme],
  );
  const deviceCheck = useMemo(
    () =>
      checkDeviceChanges(request, {
        desktopApp: isElectron,
        alerts: pushAlertsSupport() !== "supported" ? "unsupported" : alertsOn ? "on" : "off",
      }),
    [alertsOn, request],
  );
  const claimed = request.status === "claimed";
  const computerName = computerLabel(threadRef.environmentId, "its computer");
  const action = deviceCheck.kind === "ready" ? deviceCheck.edits[0]?.themeAction : undefined;
  const deleting = action?.kind === "delete";
  const systemPair = useSystemPair();
  const activeBase = useActiveTheme().base;
  const bypass = useThemeBypass();
  const trial = useThemeTrial();
  const snapshots = useThemeLibraryStore((state) => (action ? state.byEnvironment : null));
  const hydrated = useClientSettingsHydrated();
  const sync = settings.themeSameEverywhere;
  // ChatComposer keys this card by request id. Keep the first settled
  // choices so subsequent changes invalidate the card instead of silently retargeting it.
  const [review, setReview] = useState<ThemeReview | null>(() =>
    pendingThemeReview(threadRef, request.requestId),
  );
  const themeEnvironments = useThemeEnvironments();
  const waiting = action
    ? themeLibraryWait({
        action,
        environmentId: threadRef.environmentId,
        followed: themeEnvironments.map(({ environmentId }) => environmentId),
        snapshots: snapshots ?? {},
        hosted: isHostedStaticApp(),
      })
    : null;
  // The theme being deleted may still show a stand-in, whose base isn't the one to fall back to.
  const themeLoading = useThemeLoading();
  const loading =
    themeLoading &&
    action?.kind === "delete" &&
    committed.kind === "library" &&
    committed.entryId === action.theme.entryId;
  const reviewable =
    hydrated &&
    isClientSettingsHydrationSucceeded() &&
    !review &&
    !trial &&
    !bypass &&
    !loading &&
    waiting === null;
  const candidate = useMemo<ThemeReview | null>(
    () =>
      action && reviewable
        ? {
            action,
            environmentId: threadRef.environmentId,
            committed,
            activeBase,
            systemPair,
            sync,
          }
        : null,
    [action, activeBase, committed, reviewable, sync, systemPair, threadRef.environmentId],
  );
  useEffect(() => {
    if (!candidate) return;
    // Settings or a library that just arrived can bring a newer shared theme. The pick
    // sync applies it in this same round of effects, so hold the choices after that.
    const timer = setTimeout(() => setReview(candidate), 0);
    return () => clearTimeout(timer);
  }, [candidate]);
  const shownReview = review ?? candidate;
  const settled = action === undefined || review !== null;
  let problem: string | null = null;
  if (action && (bypass || trial)) {
    problem = bypass ? THEME_BYPASSED : THEME_TRIAL_RUNNING;
  } else if (waiting) {
    problem = waiting;
  } else if (review) {
    // Reconnecting can deliver a fresh object for the same request.
    if (
      !action ||
      !snapshots ||
      review.environmentId !== threadRef.environmentId ||
      canonicalJson(review.action) !== canonicalJson(action)
    ) {
      problem = STALE_THEME;
    } else {
      problem = themeReviewProblem(review, { committed, activeBase, systemPair, sync }, snapshots);
    }
  } else if (action && !candidate) {
    problem =
      hydrated && !isClientSettingsHydrationSucceeded()
        ? "Couldn't read your theme settings."
        : "Reading theme settings…";
  }

  const respond = async (allow: boolean) => {
    if (allow && (problem || !settled || deviceCheck.kind !== "ready")) return;
    setResponding(true);
    try {
      await answerSettingsChange({
        threadRef,
        requestId: request.requestId,
        allow,
        deviceLabel: settingsChangeDeviceLabel({
          desktopApp: isPrimaryEnvironmentOnThisComputer(),
          thisComputerName: primaryDescriptor?.label ?? null,
          browserLabel: describeThisBrowser().label,
        }),
        deviceEdits: deviceCheck.kind === "ready" ? deviceCheck.edits : [],
        themeReview: review,
        lines,
      });
    } finally {
      setResponding(false);
    }
  };

  const count = request.changes.length;
  return (
    <div className="px-4 py-3.5 sm:px-5 sm:py-4" data-testid="settings-change-panel">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm tracking-[0.2em] uppercase">Agent request</span>
          <span className="text-sm font-medium" data-testid="settings-change-panel-heading">
            {deleting
              ? "The agent wants to delete a saved theme"
              : action
                ? "The agent wants to set your System themes"
                : count === 1
                  ? "The agent wants to change a setting"
                  : `The agent wants to change ${count} settings`}
          </span>
        </div>
        <ul className="space-y-1">
          {lines.map((line) => (
            <li
              key={line.place}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm"
              data-testid="settings-change-panel-line"
              data-lands={line.lands}
            >
              {line.placeId !== null ? (
                <PlaceLink
                  href={placeHref(line.placeId)}
                  linkText={line.name}
                  threadEnvironmentId={threadRef.environmentId}
                  threadRef={threadRef}
                  className="top-0 shrink-0"
                >
                  {line.name}
                </PlaceLink>
              ) : (
                <span className="shrink-0 text-foreground">{line.name}</span>
              )}
              {shownReview ? null : (
                <span className="min-w-0 text-muted-foreground" data-settings-change-value>
                  {action
                    ? action.kind === "delete"
                      ? action.theme.name
                      : line.to
                    : line.from === null
                      ? `to ${line.to}`
                      : line.from === line.to
                        ? `already ${line.to}`
                        : `${line.from} → ${line.to}`}
                </span>
              )}
              <span
                className="ms-auto max-w-48 shrink-0 truncate font-mono text-[11px] text-muted-foreground"
                data-settings-change-lands
              >
                {deleting
                  ? "your library"
                  : line.lands === "computer"
                    ? computerName
                    : "this device"}
              </span>
            </li>
          ))}
        </ul>
        {shownReview && snapshots ? (
          <ThemeActionPreview review={shownReview} snapshots={snapshots} />
        ) : null}
        {problem && !claimed && !responding ? (
          <p role="status" className="text-xs text-warning-foreground">
            {problem}
          </p>
        ) : null}
        {deviceCheck.kind === "update" ? (
          <p className="text-xs text-muted-foreground" data-testid="settings-change-panel-update">
            Update Threadlines on this device to make these changes.
          </p>
        ) : null}
        {deviceCheck.kind === "elsewhere" ? (
          <p
            className="text-xs text-muted-foreground"
            data-testid="settings-change-panel-elsewhere"
          >
            {deviceCheck.note}
          </p>
        ) : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={responding || claimed}
          onClick={() => void respond(false)}
        >
          Not now
        </Button>
        <Button
          size="sm"
          variant={deleting ? "destructive-outline" : "default"}
          disabled={
            responding || claimed || !settled || deviceCheck.kind !== "ready" || problem !== null
          }
          onClick={() => void respond(true)}
        >
          {deleting ? (claimed ? "Deleting…" : "Delete") : claimed ? "Changing…" : "Change"}
        </Button>
      </div>
    </div>
  );
});

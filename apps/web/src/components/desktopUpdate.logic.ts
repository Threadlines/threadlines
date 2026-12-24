import type { DesktopUpdateActionResult, DesktopUpdateState } from "@threadlines/contracts";

export type DesktopUpdateButtonAction = "download" | "install" | "none";
export type SidebarDesktopUpdateTagTone =
  | "idle"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export interface SidebarDesktopUpdateTagPresentation {
  readonly action: DesktopUpdateButtonAction;
  readonly disabled: boolean;
  /**
   * Idle: the compact running version. Active: the one word naming what a
   * click does, or the download progress while one runs.
   */
  readonly label: string;
  readonly progressPercent: number;
  readonly tone: SidebarDesktopUpdateTagTone;
  readonly tooltip: string;
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (state.downloadedVersion) {
    return "install";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowDesktopUpdateButton(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) {
    return false;
  }
  if (state.status === "downloading") {
    return true;
  }
  return resolveDesktopUpdateButtonAction(state) !== "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(state: DesktopUpdateState): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return "This install is using the correct architecture.";
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return "This Mac has Apple Silicon, but Threadlines is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.";
  }
  if (action === "install") {
    return "This Mac has Apple Silicon, but Threadlines is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.";
  }
  return "This Mac has Apple Silicon, but Threadlines is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.";
}

export function getDesktopUpdateButtonTooltip(state: DesktopUpdateState): string {
  if (state.errorContext === "download" && state.availableVersion) {
    return `Download failed for ${state.availableVersion}. Click to retry.`;
  }
  if (state.errorContext === "install" && state.downloadedVersion) {
    return `Install failed for ${state.downloadedVersion}. Click to retry.`;
  }
  if (state.status === "available") {
    return `Update ${state.availableVersion ?? "available"} ready to download`;
  }
  if (state.status === "downloading") {
    const progress =
      typeof state.downloadPercent === "number" ? ` (${Math.floor(state.downloadPercent)}%)` : "";
    return `Downloading update${progress}`;
  }
  if (state.status === "downloaded") {
    return `Update ${state.downloadedVersion ?? state.availableVersion ?? "ready"} downloaded. Click to restart and install.`;
  }
  if (state.status === "error") {
    return state.message ?? "Update failed";
  }
  return "Up to date";
}

export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  return `Install update${version ? ` ${version}` : ""} and restart Threadlines?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.`;
}

export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  return message.length > 0 ? message : null;
}

/**
 * Why the app turned a Restart down, for the toast. Null when it took it, or
 * when the update is still downloaded: then the app is already restarting.
 */
export function getDesktopUpdateInstallRefusal(result: DesktopUpdateActionResult): string | null {
  if (result.accepted || result.state.downloadedVersion !== null) return null;
  return "That update isn't ready to install anymore.";
}

export function shouldHighlightDesktopUpdateError(state: DesktopUpdateState | null): boolean {
  if (!state) return false;
  return state.errorContext === "download" || state.errorContext === "install";
}

/**
 * "1.2.3-nightly.4+abc" → "v1.2.3". Prerelease/build tails stay in tooltips so
 * compact chips never crowd the controls beside them.
 */
export function compactVersionLabel(version: string): string {
  const releaseTriple = version.split(/[-+]/)[0] ?? version;
  return releaseTriple.startsWith("v") ? releaseTriple : `v${releaseTriple}`;
}

/** "1.2.3-nightly.4" → "v1.2.3-nightly.4": the whole version, for surfaces with room. */
export function fullVersionLabel(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

const NIGHTLY_VERSION_PATTERN = /^v?(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$/;

/**
 * Label for a target version shown beside the one already running. Stripping
 * a nightly to its base triple made "v0.3.2 available" ambiguous on the
 * nightly channel (stable 0.3.2? which of today's nightlies?), while the full
 * string is too long for a chip. The nightly run number is the release
 * workflow's run counter — monotonic across days, so it alone distinguishes
 * any two nightlies of the same base: ".222". A different base keeps the
 * triple plus the channel ("v0.3.3-nightly") so it can never read as a
 * stable release; non-nightly targets keep the compact triple, which is
 * exact for stables. Tooltips carry the full string either way.
 */
export function discriminatingVersionLabel(target: string, current: string): string {
  const targetNightly = NIGHTLY_VERSION_PATTERN.exec(target);
  if (!targetNightly) {
    return compactVersionLabel(target);
  }
  const [, base, , run] = targetNightly;
  const currentNightly = NIGHTLY_VERSION_PATTERN.exec(current);
  if (currentNightly && currentNightly[1] === base) {
    return `.${run}`;
  }
  return `${compactVersionLabel(target)}-nightly`;
}

function getSidebarDesktopUpdateTagTooltip(input: {
  readonly action: DesktopUpdateButtonAction;
  readonly isDownloading: boolean;
  readonly isError: boolean;
  readonly downloadPercent: number | null;
  /** Full target version string: the tooltip is where ambiguity goes to die. */
  readonly targetVersion: string | null;
}): string {
  const fullLabel = input.targetVersion ? fullVersionLabel(input.targetVersion) : null;
  if (input.isDownloading) {
    const subject = fullLabel ? `Downloading ${fullLabel}` : "Downloading";
    return input.downloadPercent !== null
      ? `${subject} · ${Math.floor(input.downloadPercent)}%`
      : subject;
  }
  if (input.isError) {
    const verb = input.action === "install" ? "installing" : "downloading";
    return fullLabel ? `Retry ${verb} ${fullLabel}` : `Retry ${verb} update`;
  }
  if (input.action === "install") {
    return fullLabel ? `Restart to install ${fullLabel}` : "Restart to install";
  }
  return fullLabel ? `Download ${fullLabel}` : "Download update";
}

export function getSidebarDesktopUpdateTagPresentation(
  state: DesktopUpdateState | null,
  appVersion: string,
): SidebarDesktopUpdateTagPresentation {
  const idlePresentation = {
    action: "none",
    disabled: true,
    label: compactVersionLabel(appVersion),
    progressPercent: 0,
    tone: "idle",
    tooltip: "Up to date",
  } satisfies SidebarDesktopUpdateTagPresentation;

  if (!state || !shouldShowDesktopUpdateButton(state)) {
    return idlePresentation;
  }

  const action = resolveDesktopUpdateButtonAction(state);
  const isDownloaded = action === "install" || state.status === "downloaded";
  const isDownloading = state.status === "downloading";
  const isError = shouldHighlightDesktopUpdateError(state);
  // The target version lives in the tooltip and the hover card; the chip
  // itself only names the action, so its width never depends on a version.
  const targetVersion = state.downloadedVersion ?? state.availableVersion;
  const downloadPercent = typeof state.downloadPercent === "number" ? state.downloadPercent : null;
  const progressPercent = isDownloaded
    ? 100
    : isDownloading && downloadPercent !== null
      ? Math.max(0, Math.min(100, downloadPercent))
      : 0;

  return {
    action,
    disabled: isDesktopUpdateButtonDisabled(state),
    label: isError
      ? "Retry"
      : isDownloaded
        ? "Restart"
        : isDownloading
          ? downloadPercent !== null
            ? `${Math.floor(progressPercent)}%`
            : "Downloading"
          : "Update",
    progressPercent,
    tone: isError
      ? "error"
      : isDownloaded
        ? "downloaded"
        : isDownloading
          ? "downloading"
          : "available",
    tooltip: getSidebarDesktopUpdateTagTooltip({
      action,
      isDownloading,
      isError,
      downloadPercent: isDownloading && downloadPercent !== null ? progressPercent : null,
      targetVersion: targetVersion ?? null,
    }),
  };
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) return false;
  return (
    state.status !== "checking" &&
    state.status !== "downloading" &&
    state.status !== "downloaded" &&
    state.status !== "disabled"
  );
}

export type DesktopUpdateActionKind = "check" | "download" | "install" | "none";

/**
 * What the single adaptive update action does right now: the pending
 * download/install when one exists, otherwise a manual update check when the
 * updater can accept one.
 */
export function resolveDesktopUpdateActionKind(
  state: DesktopUpdateState | null,
): DesktopUpdateActionKind {
  if (!state) return "none";
  const action = resolveDesktopUpdateButtonAction(state);
  if (action !== "none") return action;
  return canCheckForUpdate(state) ? "check" : "none";
}

export function isDesktopUpdateActionKindDisabled(state: DesktopUpdateState | null): boolean {
  if (resolveDesktopUpdateActionKind(state) === "none") return true;
  return isDesktopUpdateButtonDisabled(state);
}

export interface DesktopUpdateStatusLine {
  readonly text: string;
  /** Keys into the shared updater tone palette (updateStatusVisuals). */
  readonly tone: "neutral" | "progress" | "success" | "error";
}

/**
 * One-line updater status for the version hover card. Null when there is
 * nothing worth saying beyond the version itself (fresh idle state, or no
 * updater bridge at all).
 */
export function getDesktopUpdateStatusLine(
  state: DesktopUpdateState | null,
): DesktopUpdateStatusLine | null {
  if (!state) return null;
  if (state.status === "error") {
    return { text: state.message ?? "Update failed", tone: "error" };
  }
  const targetVersion = state.downloadedVersion ?? state.availableVersion;
  const targetLabel =
    targetVersion && state.currentVersion
      ? discriminatingVersionLabel(targetVersion, state.currentVersion)
      : targetVersion
        ? compactVersionLabel(targetVersion)
        : null;
  if (state.downloadedVersion || state.status === "downloaded") {
    // "Restart" lives on the sidebar chip the card opens from.
    return { text: `${targetLabel ?? "Update"} downloaded`, tone: "success" };
  }
  if (state.status === "downloading") {
    const subject = targetLabel ? `Downloading ${targetLabel}` : "Downloading update";
    return {
      text:
        typeof state.downloadPercent === "number"
          ? `${subject} · ${Math.floor(state.downloadPercent)}%`
          : subject,
      tone: "progress",
    };
  }
  if (state.status === "available") {
    return { text: `${targetLabel ?? "Update"} available`, tone: "progress" };
  }
  if (state.status === "checking") {
    return { text: "Checking for updates…", tone: "neutral" };
  }
  // "up-to-date" stays silent: the card's "Checked … ago" line already says it.
  if (!state.enabled || state.status === "disabled") {
    return {
      text: state.message ?? "Updates unavailable in this build",
      tone: "neutral",
    };
  }
  return null;
}

/**
 * Whether the version card should show updater controls (update track, action
 * button). False when the updater can never run in this build — the status
 * line alone explains why.
 */
export function shouldShowDesktopUpdaterControls(state: DesktopUpdateState | null): boolean {
  return state !== null && state.enabled && state.status !== "disabled";
}

/** A version as the rail's update card rolls it: the release triple, and a nightly's build. */
export interface RailUpdateCardVersion {
  /** "0.8.0": the digits that roll in the title. */
  readonly triple: string;
  /** A nightly's run number ("352"), rolling in its tag; null for any other build. */
  readonly build: string | null;
}

/** What the rail's update card says, from the updater's state. */
export interface RailUpdateCard {
  /** "Update to" while it names a version the user doesn't have yet. */
  readonly lead: "Threadlines" | "Update to";
  readonly version: RailUpdateCardVersion;
  /** The build's tag beside the version; null for a stable build. */
  readonly channel: "Nightly" | "Dev" | null;
  /** Which parts differ from the running build: they show in the update color. */
  readonly changed: { readonly triple: boolean; readonly build: boolean };
  /** The second line: where things stand, and what a click does. */
  readonly line: string;
  /**
   * What the line is about. The line rolls when this changes; within one
   * kind (a download's percent, the minutes since a check) it updates in place.
   */
  readonly lineKind:
    | "idle"
    | "fresh"
    | "checking"
    | "found"
    | "downloading"
    | "downloaded"
    | "waiting"
    | "error";
  readonly lineTone: "muted" | "error";
  /** A check is running: the digits spin until its answer lands them. */
  readonly checking: boolean;
}

/** "0.8.0-nightly.20261023.345" → triple 0.8.0, build 345; a stable version has no build. */
export function parseRailUpdateCardVersion(version: string): RailUpdateCardVersion {
  const nightly = NIGHTLY_VERSION_PATTERN.exec(version);
  if (nightly) return { triple: nightly[1] ?? version, build: nightly[3] ?? null };
  const triple = /^v?(\d+\.\d+\.\d+)/.exec(version)?.[1] ?? version.replace(/^v/, "");
  return { triple, build: null };
}

/** How long after a check its answer still reads "Up to date · checked just now". */
const RAIL_UPDATE_FRESH_CHECK_MS = 60_000;

/**
 * The rail's update card. The title always reads as one version, the one
 * the running build is, or the one an update would bring ("Update to
 * v0.8.0"), with a nightly's build in its tag; the second line keeps to
 * about one length in every state, so the card barely changes width.
 */
export function describeRailUpdateCard(input: {
  readonly state: DesktopUpdateState | null;
  readonly appVersion: string;
  readonly buildChannel: "Stable" | "Nightly" | "Dev";
  /** "5 min ago", for the last check; null before any. */
  readonly checkedAgo: string | null;
  readonly nowMs: number;
  /** A click runs the updater's pending action. */
  readonly runs: boolean;
  /** A restart was asked for and waits: "when agents finish". */
  readonly restartsWhen?: string | undefined;
}): RailUpdateCard {
  const { state, runs } = input;
  const running = parseRailUpdateCardVersion(input.appVersion);
  const channelOf = (version: RailUpdateCardVersion) =>
    version.build !== null
      ? ("Nightly" as const)
      : input.buildChannel === "Stable"
        ? null
        : input.buildChannel;
  const current = (
    lineKind: RailUpdateCard["lineKind"],
    line: string,
    lineTone: RailUpdateCard["lineTone"] = "muted",
  ): RailUpdateCard => ({
    lead: "Threadlines",
    version: running,
    channel: channelOf(running),
    changed: { triple: false, build: false },
    line,
    lineKind,
    lineTone,
    checking: state?.status === "checking",
  });

  if (state?.status === "checking") return current("checking", "Checking for a newer version…");

  const targetVersion = state?.downloadedVersion ?? state?.availableVersion ?? null;
  const target = targetVersion ? parseRailUpdateCardVersion(targetVersion) : null;
  const toTarget = (
    lineKind: RailUpdateCard["lineKind"],
    line: string,
    lineTone: RailUpdateCard["lineTone"] = "muted",
  ): RailUpdateCard =>
    target
      ? {
          lead: "Update to",
          version: target,
          channel: channelOf(target),
          changed: {
            triple: target.triple !== running.triple,
            build: target.build !== null && target.build !== running.build,
          },
          line,
          lineKind,
          lineTone,
          checking: false,
        }
      : current(lineKind, line, lineTone);

  if (state?.status === "error") {
    const message = state.message ?? "Update failed";
    const line = runs ? `${message} · click to try again` : message;
    const aboutTarget = state.errorContext === "download" || state.errorContext === "install";
    return aboutTarget ? toTarget("error", line, "error") : current("error", line, "error");
  }
  if (state && (state.downloadedVersion || state.status === "downloaded")) {
    if (input.restartsWhen) {
      return toTarget("waiting", `Restarts ${input.restartsWhen} · click to change`);
    }
    return toTarget(
      "downloaded",
      runs ? "Click to restart · running work is listed first" : "Downloaded",
    );
  }
  if (state?.status === "downloading") {
    return toTarget(
      "downloading",
      typeof state.downloadPercent === "number"
        ? `Downloading · ${Math.floor(state.downloadPercent)}%`
        : "Downloading…",
    );
  }
  if (state?.status === "available" && target) {
    // A nightly a build ahead names only the build the user has: the tag
    // above already says "Nightly".
    const have =
      target.build !== null && running.build !== null && target.triple === running.triple
        ? running.build
        : `v${running.triple}`;
    return toTarget("found", runs ? `Click to download · you have ${have}` : "Ready to download");
  }

  const checkedAt = state?.checkedAt ? new Date(state.checkedAt).getTime() : null;
  if (
    state?.status === "up-to-date" &&
    checkedAt !== null &&
    input.nowMs - checkedAt < RAIL_UPDATE_FRESH_CHECK_MS
  ) {
    return current("fresh", "Up to date · checked just now");
  }
  const checked = input.checkedAgo ? `Checked ${input.checkedAgo}` : "Not checked yet";
  return current("idle", runs ? `${checked} · click to check` : checked);
}

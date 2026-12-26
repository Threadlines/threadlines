/**
 * Self-contained HTML/CSS document for the desktop startup status window.
 *
 * Shown only when first startup takes longer than a brief grace period (for
 * example during a multi-nightly database update on a cold cache). Follows the
 * app's quiet workspace design language: light and dark tokens, solid content
 * Quit button, tabular-nums step counter, determinate progress bar with a
 * one-time step transition, and no continuous GPU animation loop.
 */

export type StartupStatusMode =
  | "compacting"
  | "firstStart"
  | "migrating"
  | "finalizing"
  | "starting";

export interface StartupStatusViewState {
  readonly displayName: string;
  readonly mode: StartupStatusMode;
  /** 1-based pending step index when migrating (e.g. 2 of 4). */
  readonly currentStep?: number | undefined;
  /** Total pending migrations in this update. */
  readonly totalSteps?: number | undefined;
  /** Fallback global migration id when pending step count is unknown. */
  readonly migrationId?: number | undefined;
  readonly latestMigrationId?: number | undefined;
}

export interface StartupStatusTheme {
  readonly dark: boolean;
  /** Optional custom theme window background hex color. */
  readonly background?: string | undefined;
}

export interface StartupStatusRenderPayload {
  readonly title: string;
  readonly description: string;
  readonly stepLabel: string;
  /** 0..100 when a determinate bar should show, or null to hide the bar. */
  readonly progressPercent: number | null;
  readonly footerNote: string;
  readonly dark: boolean;
  readonly background?: string | undefined;
}

export const STARTUP_STATUS_WINDOW_WIDTH = 420;
export const STARTUP_STATUS_WINDOW_HEIGHT = 196;

export function deriveStartupStatusPayload(
  state: StartupStatusViewState,
  theme: StartupStatusTheme,
): StartupStatusRenderPayload {
  const { displayName, mode } = state;

  if (mode === "compacting") {
    return {
      title: `Shrinking the ${displayName} database`,
      description: `Freeing space can take a few minutes. ${displayName} opens automatically when it finishes.`,
      stepLabel: "Shrinking database...",
      progressPercent: null,
      // The new copy only counts once it is whole, so the old one stays until then.
      footerNote: "Quitting now is safe. Your data stays as it is.",
      dark: theme.dark,
      ...(theme.background !== undefined ? { background: theme.background } : {}),
    };
  }

  if (mode === "firstStart") {
    return {
      title: `Setting up ${displayName}`,
      description: `The first start takes a little longer. ${displayName} opens automatically when it is ready.`,
      stepLabel: "Getting ready...",
      progressPercent: null,
      footerNote: "Quitting now is safe.",
      dark: theme.dark,
      ...(theme.background !== undefined ? { background: theme.background } : {}),
    };
  }

  if (mode === "migrating") {
    const hasPendingSteps =
      state.currentStep !== undefined &&
      state.totalSteps !== undefined &&
      state.totalSteps > 0 &&
      state.currentStep > 0;
    const clampedStep = hasPendingSteps
      ? Math.min(state.currentStep!, state.totalSteps!)
      : undefined;
    const stepLabel = hasPendingSteps
      ? `Step ${clampedStep} of ${state.totalSteps}`
      : state.migrationId !== undefined && state.latestMigrationId !== undefined
        ? `Update ${state.migrationId} of ${state.latestMigrationId}`
        : "Updating database...";
    const progressPercent = hasPendingSteps
      ? Math.round(Math.max(10, Math.min(96, ((clampedStep! - 0.5) / state.totalSteps!) * 100)))
      : null;

    return {
      title: `Updating ${displayName} data`,
      description: `Large histories can take a few minutes. ${displayName} opens automatically when it finishes.`,
      stepLabel,
      progressPercent,
      footerNote: "Quitting now is safe. Completed steps are kept.",
      dark: theme.dark,
      ...(theme.background !== undefined ? { background: theme.background } : {}),
    };
  }

  if (mode === "finalizing") {
    return {
      title: `Updating ${displayName} data`,
      description: `The database update is done. ${displayName} is opening now.`,
      stepLabel: "Finishing startup...",
      progressPercent: 100,
      footerNote: "Quitting now is safe.",
      dark: theme.dark,
      ...(theme.background !== undefined ? { background: theme.background } : {}),
    };
  }

  return {
    title: `Starting ${displayName}`,
    description: `The background service is taking longer than usual. ${displayName} opens automatically once it is ready.`,
    stepLabel: "Waiting for background service...",
    progressPercent: null,
    footerNote: "Quitting now is safe.",
    dark: theme.dark,
    ...(theme.background !== undefined ? { background: theme.background } : {}),
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeBackgroundColor(color: string | undefined): string | undefined {
  if (color === undefined) return undefined;
  const trimmed = color.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : undefined;
}

export function renderStartupStatusHtml(
  state: StartupStatusViewState,
  theme: StartupStatusTheme,
): string {
  const payload = deriveStartupStatusPayload(state, theme);
  const safeBackground = sanitizeBackgroundColor(payload.background);
  const bodyStyle = safeBackground !== undefined ? ` style="--bg:${safeBackground}"` : "";
  const barHidden = payload.progressPercent === null ? " hidden" : "";
  const barWidth = payload.progressPercent === null ? 0 : payload.progressPercent;

  return `<!doctype html>
<html lang="en" data-theme="${payload.dark ? "dark" : "light"}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none'" />
<title>${escapeHtml(payload.title)}</title>
<style>
  :root {
    --bg: #fafafa;
    --fg: #111827;
    --muted: #52525b;
    --border: rgba(0, 0, 0, 0.10);
    --track: rgba(0, 0, 0, 0.10);
    --accent: #00347d;
    --graph: #00347d;
    --control: #ffffff;
    --control-hover: #f5f5f5;
    --control-pressed: #ececec;
    --control-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.16), 0 1px 1.5px rgba(0, 0, 0, 0.10);
    --control-shadow-pressed: 0 0 0 0.5px rgba(0, 0, 0, 0.16);
  }
  :root[data-theme="dark"] {
    --bg: #1b1c1f;
    --fg: #f4f4f5;
    --muted: #a1a1aa;
    --border: rgba(255, 255, 255, 0.10);
    --track: rgba(255, 255, 255, 0.14);
    --accent: #1855c1;
    --graph: #6e94fa;
    --control: rgba(255, 255, 255, 0.10);
    --control-hover: rgba(255, 255, 255, 0.14);
    --control-pressed: rgba(255, 255, 255, 0.07);
    --control-shadow: inset 0 0.5px 0 rgba(255, 255, 255, 0.16), 0 1px 1.5px rgba(0, 0, 0, 0.35);
    --control-shadow-pressed: inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
    -webkit-user-select: none;
  }
  .shell {
    width: 100%;
    height: 100%;
    padding: 20px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    border: 1px solid var(--border);
    -webkit-app-region: drag;
  }
  .top {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .header {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .mark {
    width: 22px;
    height: 12px;
    flex-shrink: 0;
    color: var(--fg);
  }
  .title {
    font-size: 15px;
    line-height: 20px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--fg);
  }
  .description {
    font-size: 13px;
    line-height: 18px;
    font-weight: 400;
    color: var(--muted);
  }
  .progress {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 12px;
  }
  .track {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: var(--track);
    overflow: hidden;
  }
  .track[hidden] {
    display: none;
  }
  .fill {
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 220ms ease-out;
  }
  .step-label {
    font-size: 12px;
    line-height: 16px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    color: var(--muted);
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 14px;
  }
  .note {
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
  }
  .quit-button {
    -webkit-app-region: no-drag;
    flex-shrink: 0;
    height: 28px;
    padding: 0 12px;
    border: 0;
    border-radius: 6px;
    background: var(--control);
    box-shadow: var(--control-shadow);
    color: var(--fg);
    font: inherit;
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    transition: background-color 120ms ease-out, box-shadow 120ms ease-out;
  }
  .quit-button:hover {
    background: var(--control-hover);
  }
  .quit-button:active {
    background: var(--control-pressed);
    box-shadow: var(--control-shadow-pressed);
  }
  .quit-button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
</head>
<body${bodyStyle}>
  <main class="shell" role="status" aria-live="polite">
    <div class="top">
      <div class="header">
        <svg class="mark" viewBox="36 86 184 100" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id="tl-live" gradientUnits="userSpaceOnUse" x1="108" y1="98" x2="194" y2="162">
              <stop offset="0" stop-color="currentColor" stop-opacity="0.45" />
              <stop offset="1" stop-color="var(--graph)" />
            </linearGradient>
          </defs>
          <g stroke-linecap="round" stroke-width="10">
            <path d="M 44 98 L 212 98" stroke="currentColor" stroke-opacity="0.35" />
            <path d="M 108 98 C 134 98 134 162 160 162 L 188 162" stroke="url(#tl-live)" />
          </g>
          <g fill="currentColor" fill-opacity="0.5">
            <circle cx="70" cy="98" r="7" />
            <circle cx="108" cy="98" r="8.5" />
            <circle cx="178" cy="98" r="7" />
          </g>
          <circle cx="194" cy="162" r="21" fill="var(--graph)" opacity="0.16" />
          <circle cx="194" cy="162" r="12.5" fill="var(--graph)" />
        </svg>
        <h1 class="title" id="status-title">${escapeHtml(payload.title)}</h1>
      </div>
      <p class="description" id="status-description">${escapeHtml(payload.description)}</p>
      <div class="progress">
        <div class="track" id="status-track"${barHidden} role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${barWidth}">
          <div class="fill" id="status-fill" style="width:${barWidth}%"></div>
        </div>
        <div class="step-label" id="status-step">${escapeHtml(payload.stepLabel)}</div>
      </div>
    </div>
    <div class="footer">
      <span class="note" id="status-note">${escapeHtml(payload.footerNote)}</span>
      <button type="button" class="quit-button" id="quit-button">Quit</button>
    </div>
  </main>
</body>
</html>`;
}

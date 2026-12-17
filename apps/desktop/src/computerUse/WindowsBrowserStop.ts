import { randomUUID } from "node:crypto";
import { BrowserWindow, screen, type Rectangle } from "electron";
import { isAppWindow } from "../electron/ElectronWindow.ts";

export interface WindowsStopState {
  readonly grantId: string;
  readonly grants: readonly string[];
  readonly target: string;
  readonly action: string;
  readonly mode: "Background" | "Foreground" | "Browser tab";
  readonly paused: boolean;
  readonly canPause: boolean;
  /** A physical pixel on the target monitor, never a window handle. */
  readonly monitor?: (Electron.Point & { avoid?: Electron.Point[] }) | undefined;
}

export function stopBounds(area: Rectangle): Rectangle {
  const width = Math.min(480, area.width);
  const height = Math.min(64, area.height);
  return {
    width,
    height,
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.min(16, area.height - height),
  };
}

// Keep the user's dragged position unless it covers the next click or drag.
export function avoidInput(area: Rectangle, current: Rectangle, path: Electron.Point[]) {
  const clear = (r: Rectangle) =>
    path.every(
      (p) =>
        p.x < r.x - 6 || p.x >= r.x + r.width + 6 || p.y < r.y - 6 || p.y >= r.y + r.height + 6,
    );
  if (clear(current)) return current;
  const top = stopBounds(area);
  for (const y of [top.y, area.y + area.height - top.height - (top.y - area.y)]) {
    const margin = Math.min(16, top.x - area.x);
    for (const x of [top.x, area.x + margin, area.x + area.width - top.width - margin]) {
      const candidate = { ...top, x, y };
      if (clear(candidate)) return candidate;
    }
  }
  // The native guard still refuses any covered point.
  return current;
}

const stopWidth = 82,
  stopHeight = 36,
  stopRight = 12;

function escapeLabel(value: string) {
  return Array.from(value)
    .slice(0, 100)
    .join("")
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stopPage(state: WindowsStopState, stop: string, toggle: string) {
  const more = state.grants.length - 1;
  const mode = state.paused ? "Paused" : escapeLabel(state.mode);
  const action = state.paused || !state.action ? "" : " · " + escapeLabel(state.action);
  const html = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Threadlines computer control</title>
<style>
  :root { color-scheme:dark; font:14px "Segoe UI",system-ui }
  body { box-sizing:border-box; margin:0; padding:0 ${stopRight + stopWidth + 10}px 0 20px; height:100vh;
    display:flex; gap:10px; align-items:center; border-radius:32px; overflow:hidden;
    background:#18181b; color:white; border:1px solid #ffffff47;
    user-select:none; -webkit-app-region:drag }
  i { width:10px; height:10px; border-radius:50%; background:${state.paused ? "orange" : "springgreen"} }
  div { flex:1; min-width:0 }
  strong, span { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
  strong { font-weight:600 }
  span, small { font-size:13px; color:#ffffffcb }
  a { -webkit-app-region:no-drag; font-weight:600; text-decoration:none; color:white;
    padding:8px 12px; background:#ffffff1a; border-radius:18px; white-space:nowrap }
  a:last-child { position:fixed; right:${stopRight}px; width:${stopWidth}px; top:calc(50% - ${stopHeight / 2}px);
    padding:0; line-height:${stopHeight}px; text-align:center; background:#ff605f30; color:#ffbaba }
  a:hover, a:focus-visible { background:Highlight; color:HighlightText }
  @media(max-width:390px) { body { gap:6px; padding:0 ${stopRight + stopWidth + 6}px 0 14px } a { padding:8px } }
</style>
<i></i><div><strong><bdi>${escapeLabel(state.target)}</bdi></strong><span>${mode}${action}</span></div>
${more ? `<small>+${more} more</small>` : ""}
${state.canPause ? `<a draggable="false" href="${toggle}">${state.paused ? "Resume" : "Pause"}</a>` : ""}
<a draggable="false" href="${stop}">Stop all</a>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function createWindowsBrowserStop(
  stopAll: () => void,
  setPaused: (id: string, paused: boolean) => void,
) {
  let current: BrowserWindow | null = null;
  let content = "";
  let displayId: number | undefined;
  let revision = 0;
  let resumeAfter = 0;
  let latest: WindowsStopState | null = null;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  const links = new Map<string, () => void>();

  function invalidate() {
    clearTimeout(refresh);
    links.clear();
    revision++;
  }
  function destroy() {
    invalidate();
    const window = current;
    current = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  function createWindow(bounds: Rectangle) {
    const owner = BrowserWindow.getAllWindows().find(isAppWindow);
    const window = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      webPreferences: {
        partition: "threadlines-browser-stop",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
      },
    });
    current = window;
    owner?.once("closed", destroy);
    window.once("closed", () => {
      owner?.off("closed", destroy);
      if (current === window) {
        invalidate();
        current = null;
        stopAll();
      }
    });
    function onLink(url: string) {
      if (current !== window) return;
      // Pause and Resume share a hit area. Ignore the second click
      // of a double-click, including a pause caused by physical takeover.
      if (latest?.paused && performance.now() < resumeAfter && links.get(url) !== stopAll) return;
      const run = links.get(url);
      links.delete(url);
      run?.();
    }
    // Stop at mouse-down in a fixed hit area. A page reload between down
    // and up must never swallow a panic click. Links also support keyboards.
    window.webContents.on("before-mouse-event", (event, mouse) => {
      if (current !== window || mouse.type !== "mouseDown" || mouse.button !== "left") return;
      const { width, height } = window.getContentBounds();
      const right = width - stopRight;
      if (
        mouse.x < right - stopWidth ||
        mouse.x >= right ||
        Math.abs(mouse.y - height / 2) >= stopHeight / 2
      )
        return;
      event.preventDefault();
      stopAll();
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      onLink(url);
      return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event) => {
      event.preventDefault();
      onLink(event.url);
    });
    window.webContents.on("will-redirect", (event) => event.preventDefault());
    window.once("ready-to-show", () => {
      if (current === window && !window.isDestroyed()) window.showInactive();
    });
    window.setContentProtection(true);
    return window;
  }

  function update(next: WindowsStopState | null, allowOpen = true) {
    const previous = latest;
    latest = next;
    if (!next) return destroy();
    if (!current && !allowOpen) return;
    try {
      if (next.paused && (!previous?.paused || previous.grantId !== next.grantId))
        resumeAfter = performance.now() + 800;
      const { monitor, ...labels } = next;
      const key = JSON.stringify(labels);
      const display = screen.getDisplayNearestPoint(
        next.monitor ? screen.screenToDipPoint(next.monitor) : screen.getCursorScreenPoint(),
      );
      const bounds = stopBounds(display.workArea);
      const window = current ?? createWindow(bounds);
      const currentBounds = displayId === display.id ? window.getBounds() : bounds;
      const placed = avoidInput(
        display.workArea,
        currentBounds,
        monitor?.avoid?.map((p) => screen.screenToDipPoint(p)) ?? [],
      );
      if (displayId !== display.id || placed !== currentBounds) window.setBounds(placed);
      displayId = display.id;
      if (content === key && current === window && links.size) return;
      content = key;
      invalidate();
      const load = revision;
      const stop = "https://stop.invalid/" + randomUUID();
      const toggle = "https://stop.invalid/" + randomUUID();
      links.set(stop, stopAll);
      if (next.canPause) links.set(toggle, () => setPaused(next.grantId, !next.paused));
      refresh = setTimeout(() => {
        if (current !== window || revision !== load) return;
        content = "";
        update(latest, false);
      }, 120_000);
      refresh.unref?.();
      void window.loadURL(stopPage(next, stop, toggle)).catch(() => {
        if (current === window && revision === load) destroy();
      });
    } catch {
      // The tray and panic shortcut still work if window creation fails.
      destroy();
    }
  }
  return update;
}

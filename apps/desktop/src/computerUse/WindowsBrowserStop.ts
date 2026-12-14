import { BrowserWindow, screen } from "electron";
import { isAppWindow } from "../electron/ElectronWindow.ts";

const STOP_URL = "https://stop.invalid/";
const WIDTH = 282;
const HEIGHT = 48;

// A fixed document with no scripts, preload, or app session. Only the label is draggable.
const DOCUMENT = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Threadlines computer control</title>
<style>
  :root { color-scheme: light dark }
  body { margin:0; background:Canvas; color:CanvasText; display:flex; align-items:center;
    font:13px "Segoe UI",system-ui; height:100vh; user-select:none; -webkit-app-region:drag }
  span { display:flex; align-items:center; gap:10px; padding-left:14px; flex:1; font-weight:600 }
  svg { color:AccentColor }
  a { -webkit-app-region:no-drag; color:CanvasText; text-decoration:none; font-weight:600;
    display:flex; align-items:center; gap:7px; margin-right:8px; padding:6px 10px;
    border:1px solid ButtonBorder; border-radius:6px; background:ButtonFace }
  a::before { content:""; width:9px; height:9px; background:currentColor; border-radius:2px }
  a:hover, a:focus-visible { background:Highlight; color:HighlightText }
</style>
<span><svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5">
  <rect x="1.5" y="2.5" width="15" height="13" rx="2"/><path d="M2 6.5h14"/></svg>Computer control</span>
<a href="${STOP_URL}" draggable="false" aria-label="Stop all computer control">Stop all</a>`;

export function createWindowsBrowserStop(stopAll: () => void) {
  let current: BrowserWindow | null = null;

  function destroy() {
    const window = current;
    current = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  function show() {
    const owner = BrowserWindow.getAllWindows().find(isAppWindow);
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const window = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      x: workArea.x + Math.round((workArea.width - WIDTH) / 2),
      y: workArea.y + 12,
      show: false,
      frame: false,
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
    // Closing the main window must still trigger window-all-closed. Hiding it
    // in the tray, on the other hand, leaves browser control running.
    owner?.once("closed", destroy);
    window.once("closed", () => {
      owner?.off("closed", destroy);
      if (current === window) {
        current = null;
        stopAll();
      }
    });
    function onLink(url: string) {
      if (current === window && url === STOP_URL) stopAll();
    }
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
    void window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DOCUMENT)}`)
      .catch(() => {
        if (current === window) destroy();
      });
  }

  return (visible: boolean) => {
    if (!visible) {
      destroy();
    } else if (!current) {
      try {
        show();
      } catch {
        // The tray and panic shortcut must keep working if window creation fails.
        destroy();
      }
    }
  };
}

/**
 * Starts the Android app's native behaviour around the web UI: system bar
 * colors that follow the theme, the back button, pairing links opened from
 * other apps, the splash screen, and the background connection service.
 * Loaded only in the Android build (see main.tsx).
 */
import { App } from "@capacitor/app";
import { SplashScreen } from "@capacitor/splash-screen";
import { SystemBars, SystemBarsStyle } from "@capacitor/core";
import type { AnyRouter } from "@tanstack/react-router";

import { installAppVisibilityShim } from "./appVisibility";
import { installNativeRelayJoinFetch } from "./nativeFetch";
import { useNativeSettings } from "./nativeSettings";
import { openPairingLink } from "./pairingLinks";
import { ThreadlinesShell } from "./shellPlugin";

/** Overlays the back button closes before it navigates: dialogs, sheets, menus, pickers. */
const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-slot='popover-popup']",
  "[data-slot='sheet-popup']",
].join(",");

function isVisible(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hasOpenOverlay(): boolean {
  return Array.from(document.querySelectorAll(OPEN_OVERLAY_SELECTOR)).some(isVisible);
}

/** Closes the top overlay the way a keyboard would: they all close on Escape. */
function dismissTopOverlay() {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  const init: KeyboardEventInit = {
    key: "Escape",
    code: "Escape",
    keyCode: 27,
    bubbles: true,
    cancelable: true,
  } as KeyboardEventInit;
  target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  // The overlay hands focus back to its trigger, and after a key press that
  // reads as keyboard use: its tooltip would open. A finger never did that.
  window.setTimeout(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body && !isTextField(focused)) {
      focused.blur();
    }
  }, 60);
}

function isTextField(element: HTMLElement): boolean {
  return (
    element.isContentEditable ||
    element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLInputElement && !["button", "checkbox", "radio"].includes(element.type))
  );
}

function installBackButton(router: AnyRouter) {
  void App.addListener("backButton", () => {
    // The on-screen keyboard closes itself first; Android sends no back press for that.
    if (hasOpenOverlay()) {
      dismissTopOverlay();
      return;
    }
    if (router.history.canGoBack()) {
      router.history.back();
      return;
    }
    // At the root: leave the app running, like the home button does.
    void App.minimizeApp();
  });
}

/** Light bar icons over a dark theme, dark icons over a light one. */
function installSystemBarsTheme() {
  const root = document.documentElement;
  let last: SystemBarsStyle | null = null;
  const sync = () => {
    const style = root.classList.contains("dark") ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
    if (style === last) return;
    last = style;
    void SystemBars.setStyle({ style }).catch(() => {});
  };
  sync();
  new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ["class"] });
}

function installPairingLinks() {
  void App.addListener("appUrlOpen", ({ url }) => {
    openPairingLink(url);
  });
  // A link that launched the app (cold start).
  void App.getLaunchUrl()
    .then((launch) => {
      if (launch?.url && !sessionStorage.getItem("threadlines:native:launch-url-handled")) {
        sessionStorage.setItem("threadlines:native:launch-url-handled", "1");
        openPairingLink(launch.url);
      }
    })
    .catch(() => {});
}

/**
 * Keeps the background connection service in step with the switch. The
 * service only keeps the process (and so the open connections) alive; the
 * alerts themselves come from NativeAlertsRuntime.
 */
function installKeepAlive() {
  const apply = (on: boolean) => {
    if (on) {
      void ThreadlinesShell.startKeepAlive({
        title: "Threadlines Mobile",
        text: "Connected to your computers. Alerts arrive while the app is closed.",
      }).catch(() => {});
    } else {
      void ThreadlinesShell.stopKeepAlive().catch(() => {});
    }
  };
  const wanted = () => {
    const settings = useNativeSettings.getState();
    return settings.stayConnected && settings.alertsEnabled;
  };
  let current = wanted();
  apply(current);
  useNativeSettings.subscribe(() => {
    const next = wanted();
    if (next === current) return;
    current = next;
    apply(next);
  });
}

/**
 * Android 17 blocks the WebView from the LAN and the tailnet until the app
 * holds the local network permission. Every direct connection (Tailscale, a
 * computer at home) needs it, so it is asked for at start, once.
 */
function ensureLocalNetworkAccess() {
  void ThreadlinesShell.checkLocalNetwork()
    .then(({ state }) =>
      state === "prompt" || state === "prompt-with-rationale"
        ? ThreadlinesShell.requestLocalNetwork()
        : null,
    )
    .catch(() => {});
}

export function startNativeShell(router: AnyRouter) {
  document.documentElement.classList.add("native-shell", "native-android");
  installAppVisibilityShim();
  installNativeRelayJoinFetch();
  ensureLocalNetworkAccess();
  installSystemBarsTheme();
  installBackButton(router);
  installPairingLinks();
  installKeepAlive();
  // The page paints its own loading state; the splash only covers WebView start-up.
  requestAnimationFrame(() => {
    void SplashScreen.hide({ fadeOutDuration: 150 }).catch(() => {});
  });
}

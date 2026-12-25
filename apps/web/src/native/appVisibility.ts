/**
 * While the background connection runs, the app's WebView keeps telling
 * Chromium it is on screen (BackgroundWebView.java), so the page isn't frozen
 * and alerts can fire. The UI must still know when nobody can see it: alerts
 * for the open thread, the working animations, "in use" for quiet alerts all
 * read `document.visibilityState` and focus. This shim answers those from the
 * app's real state (in front or not), and announces the changes the same way
 * a browser would.
 */
import { App } from "@capacitor/app";

let appActive = true;

export function isAppActive(): boolean {
  return appActive;
}

export function installAppVisibilityShim() {
  const visibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
  const hidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
  if (!visibility?.get || !hidden?.get) return;
  const readVisibility = visibility.get;
  const readHidden = hidden.get;

  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (appActive ? (readVisibility.call(document) as DocumentVisibilityState) : "hidden"),
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => !appActive || (readHidden.call(document) as boolean),
  });
  const hasFocus = document.hasFocus.bind(document);
  document.hasFocus = () => appActive && hasFocus();

  const apply = (isActive: boolean) => {
    if (isActive === appActive) return;
    appActive = isActive;
    console.debug("[native-alerts]", JSON.stringify({ event: "app-state", isActive }));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event(isActive ? "focus" : "blur"));
  };
  void App.getState()
    .then((state) => apply(state.isActive))
    .catch(() => {});
  void App.addListener("appStateChange", ({ isActive }) => apply(isActive));
}

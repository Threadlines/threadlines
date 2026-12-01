/**
 * Sign-in pop-ups: the one kind of page request that gets a real window.
 *
 * "Sign in with Google" and its kind open a window with `window.open(...)`
 * and wait for it to send the result back through `window.opener`, or submit
 * a SAML/OIDC POST form into a new window. As a panel tab that cannot happen:
 * `window.open` returns nothing to a page whose request became a tab, and a
 * tab GET drops POST bodies. So pop-up requests open a real window above the
 * app window, in the page's own profile.
 *
 * The page asks for the window but does not shape it. Only its size comes
 * from the request, so no page can take away the frame and the title that say
 * which site the window shows. It goes only where its opener may (see
 * `PreviewAutomation.guardPopup`), and asks about anywhere else or untrusted
 * local certificates on the window itself: the panel's approval line is behind
 * it, out of sight.
 */
import type * as Electron from "electron";

/** What a sign-in pop-up's site question can be answered with. */
export type SignInPopupAnswer = "allowSite" | "allowAllSites" | "decline";

/** Pop-ups a profile's pages may have open at once; a sign-in needs one (or two for federated SSO). */
export const MAX_SIGN_IN_POPUPS = 3;

const DEFAULT_SIZE = { width: 500, height: 640 };
const MIN_SIZE = 320;
const MAX_SIZE = { width: 1200, height: 1000 };
const RESERVED_FRAME_NAMES = new Set(["", "_blank", "_self", "_parent", "_top"]);

function isAllowedPopupUrl(url: string): boolean {
  if (url === "" || url === "about:blank") {
    return true;
  }
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether a window feature string explicitly severs `window.opener` via
 * `noopener` (e.g. `window.open(url, "_blank", "noopener,noreferrer")`).
 * Parsed as feature tokens so `noopener=no` is not mistaken for `noopener`.
 */
function hasNoopenerFeature(features: string): boolean {
  for (const rawToken of features.split(/[\s,]+/)) {
    const token = rawToken.trim().toLowerCase();
    if (token === "") continue;
    const [key, value] = token.split("=", 2);
    if (key === "noopener" && value !== "no" && value !== "0" && value !== "false") {
      return true;
    }
  }
  return false;
}

/** Whether a `window.open` target names a custom window rather than a standard target keyword. */
function isNamedPopupTarget(frameName: string | undefined): boolean {
  if (frameName === undefined) return false;
  return !RESERVED_FRAME_NAMES.has(frameName.trim().toLowerCase());
}

/**
 * Whether a page's request for a new window is a sign-in pop-up rather than an
 * ordinary panel tab:
 * - any request carrying a POST body (e.g. SAML / OIDC `form_post`),
 * - any blank window (`about:blank` or `""`) opened to redirect after async work,
 * - a `new-window` request with window features,
 * - a `foreground-tab` request with window features that keeps `window.opener`, or
 * - a `new-window` / `foreground-tab` request targeting a named window (e.g. `window.open(url, "login")`).
 *
 * Ordinary `<a target="_blank">`, Cmd-click, middle-click, Shift-click, and
 * `window.open(url, "_blank", "noopener,noreferrer")` stay panel tabs.
 */
export function isSignInPopupRequest(details: {
  readonly url: string;
  readonly disposition: string;
  readonly features: string;
  readonly frameName?: string;
  readonly postBody?: Electron.PostBody | null;
}): boolean {
  if (!isAllowedPopupUrl(details.url)) {
    return false;
  }
  if (details.postBody != null) {
    return true;
  }
  const isWindowOrTab =
    details.disposition === "new-window" || details.disposition === "foreground-tab";
  if (!isWindowOrTab) {
    return false;
  }
  if (details.url === "" || details.url === "about:blank") {
    return true;
  }
  const hasFeatures = details.features.trim() !== "";
  if (details.disposition === "new-window" && hasFeatures) {
    return true;
  }
  if (
    details.disposition === "foreground-tab" &&
    hasFeatures &&
    !hasNoopenerFeature(details.features)
  ) {
    return true;
  }
  return isNamedPopupTarget(details.frameName);
}

/**
 * Converts an Electron `HandlerDetails.postBody` into `WebContents.loadURL`
 * options so approving a site on a pop-up's first load replays the original
 * POST payload instead of downgrading to a GET.
 */
export function buildPostLoadOptions(
  postBody: Electron.PostBody | null | undefined,
  referrer?: Electron.Referrer | null,
): Electron.LoadURLOptions | undefined {
  if (postBody == null) return undefined;
  const httpReferrer = referrer != null && referrer.url.trim() !== "" ? referrer : undefined;
  const contentType = postBody.contentType.trim();
  if (contentType === "" || /[\r\n]/.test(contentType)) {
    return {
      postData: postBody.data,
      ...(httpReferrer === undefined ? {} : { httpReferrer }),
    };
  }
  const boundary = postBody.boundary?.trim();
  const headerValue =
    boundary !== undefined && boundary !== "" && !/[\r\n]/.test(boundary)
      ? `${contentType}; boundary=${boundary}`
      : contentType;
  return {
    postData: postBody.data,
    extraHeaders: `Content-Type: ${headerValue}`,
    ...(httpReferrer === undefined ? {} : { httpReferrer }),
  };
}

/**
 * Window options as Electron hands them to `createWindow`: with the new page in
 * `webContents`, an option its types leave out.
 */
export type SignInPopupWindowOptions = Electron.BrowserWindowConstructorOptions & {
  readonly webContents?: Electron.WebContents;
};

/**
 * The window a pop-up opens in, from what Electron made of the request.
 *
 * Electron reads the page's feature string into window options, frame and
 * always-on-top included. Only the size is kept, within bounds, and the window
 * is centred on the app window rather than wherever the page placed it. The
 * page's preferences are its opener's, already sandboxed; they are restated
 * rather than trusted, and the new page Electron made is handed on as it is.
 */
export function signInPopupWindowOptions(
  requested: SignInPopupWindowOptions,
  parent: Electron.BrowserWindow,
  options?: { readonly deferShow?: boolean },
): SignInPopupWindowOptions {
  const width = clamp(requested.width ?? DEFAULT_SIZE.width, MIN_SIZE, MAX_SIZE.width);
  const height = clamp(requested.height ?? DEFAULT_SIZE.height, MIN_SIZE, MAX_SIZE.height);
  const area = parent.getBounds();
  const { preload: _preload, ...inherited } = requested.webPreferences ?? {};
  const deferShow = options?.deferShow === true;
  return {
    ...(requested.webContents === undefined ? {} : { webContents: requested.webContents }),
    webPreferences: {
      ...inherited,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
    },
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    ...(deferShow ? {} : { parent }),
    show: !deferShow,
    title: "Sign in",
    autoHideMenuBar: true,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: "#ffffff",
  };
}

/** Callback invoked when a pop-up hits an untrusted private-network certificate. */
export type SignInPopupCertificateRefusal = (
  url: string,
  host: string,
  fingerprint: string,
  error: string,
  decide: (trust: boolean) => void,
) => void;

/** What a pop-up needs from the app around it. */
export interface SignInPopupHost {
  /** Holds the pop-up's navigations to its opener's sites; see `PreviewAutomation.guardPopup`. */
  readonly guard: (
    contents: Electron.WebContents,
    onRefused: (url: string, host: string) => void,
    onUntrustedCertificate: SignInPopupCertificateRefusal,
  ) => void;
  /**
   * Asks the user whether the pop-up may open `host`. Aborting the signal
   * takes the question back; what it then resolves with is ignored.
   */
  readonly ask: (
    popup: Electron.BrowserWindow,
    host: string,
    signal: AbortSignal,
  ) => Promise<SignInPopupAnswer>;
  /**
   * Asks the user whether to trust a private-network certificate presented to
   * the pop-up. Aborting the signal takes the question back.
   */
  readonly askCertificate: (
    popup: Electron.BrowserWindow,
    host: string,
    error: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Lets the opener, and so the pop-up, go to `host` now, and records it for the project. */
  readonly allow: (host: string, allowAll: boolean) => void;
  /** Trusts `fingerprint` for `host` on the opener's project now, and records it for the project. */
  readonly trustCertificate: (host: string, fingerprint: string) => void;
  /** Opens a nested sign-in pop-up within the opener project's cap and budget. */
  readonly openPopup: (details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse;
  /** Opens what the pop-up itself asks to open as a tab beside its opener. */
  readonly openInTab: (url: string, background: boolean) => void;
  readonly showContextMenu: (
    contents: Electron.WebContents,
    params: Electron.ContextMenuParams,
  ) => void;
  /** Tells the panel the opener has this pop-up open, or no longer has. */
  readonly report: (popupId: number, url: string, open: boolean) => void;
}

type ActiveQuestion =
  | {
      readonly kind: "site";
      readonly host: string;
      url: string;
      readonly controller: AbortController;
      readonly cancel: () => void;
    }
  | {
      readonly kind: "certificate";
      readonly host: string;
      readonly fingerprint: string;
      readonly controller: AbortController;
      readonly cancel: () => void;
    };

/**
 * Makes a new pop-up window behave as one: guarded, asking about sites and
 * untrusted private-network certificates itself, titled with the site it shows.
 * Runs before its first page loads, so nothing gets past the guard.
 */
export function setUpSignInPopup(
  popup: Electron.BrowserWindow,
  requestedUrl: string,
  host: SignInPopupHost,
  initialRequest?: {
    readonly postBody?: Electron.PostBody | null | undefined;
    readonly referrer?: Electron.Referrer | null | undefined;
  },
): void {
  const contents = popup.webContents;
  const popupId = contents.id;
  let pendingInitialPostBody: Electron.PostBody | null = initialRequest?.postBody ?? null;
  const initialReferrer = initialRequest?.referrer ?? null;

  // One question at a time, and an answer only ever lets in the site or
  // certificate it named. The page can move on while the user reads, taking
  // the previous question back cleanly.
  let asking: ActiveQuestion | null = null;
  const cancelActiveQuestion = () => {
    if (asking === null) return;
    const previous = asking;
    asking = null;
    previous.cancel();
  };

  const askAboutSite = (url: string, site: string) => {
    if (asking !== null && asking.kind === "site" && asking.host === site) {
      asking.url = url;
      return;
    }
    cancelActiveQuestion();
    const controller = new AbortController();
    const question: ActiveQuestion = {
      kind: "site",
      host: site,
      url,
      controller,
      cancel: () => controller.abort(),
    };
    asking = question;
    void host
      .ask(popup, site, controller.signal)
      .catch((): SignInPopupAnswer => "decline")
      .then((answer) => {
        if (asking !== question) return;
        asking = null;
        if (popup.isDestroyed()) return;
        if (answer === "decline") {
          // A sign-in that may not reach its provider has nothing left to
          // show. Destroyed rather than closed: a page can refuse a close.
          popup.destroy();
          return;
        }
        host.allow(question.host, answer === "allowAllSites");
        const postBody =
          pendingInitialPostBody !== null && question.url === requestedUrl
            ? pendingInitialPostBody
            : null;
        pendingInitialPostBody = null;
        const loadOptions = buildPostLoadOptions(postBody, initialReferrer);
        // Loaded rather than let through, since the navigation was already
        // stopped. Its redirects still pass the guard.
        void (
          loadOptions === undefined
            ? contents.loadURL(question.url)
            : contents.loadURL(question.url, loadOptions)
        ).catch(() => {});
      });
  };

  const askAboutCertificate: SignInPopupCertificateRefusal = (
    _url,
    site,
    fingerprint,
    error,
    decide,
  ) => {
    let settled = false;
    const finish = (trust: boolean) => {
      if (settled) return;
      settled = true;
      decide(trust);
    };
    cancelActiveQuestion();
    const controller = new AbortController();
    const question: ActiveQuestion = {
      kind: "certificate",
      host: site,
      fingerprint,
      controller,
      cancel: () => {
        controller.abort();
        finish(false);
      },
    };
    asking = question;
    void host
      .askCertificate(popup, site, error, controller.signal)
      .catch(() => false)
      .then((trusted) => {
        if (asking !== question) {
          finish(false);
          return;
        }
        asking = null;
        if (popup.isDestroyed() || !trusted) {
          finish(false);
          return;
        }
        host.trustCertificate(question.host, question.fingerprint);
        // Settling the original certificate-error callback lets Chromium resume
        // the exact in-flight request (POST bodies included).
        finish(true);
      });
  };

  host.guard(contents, askAboutSite, askAboutCertificate);
  // Heading to any other site, allowed or not, takes the question back: an
  // answer about a site the page has left must not pull it back there.
  contents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    if (details.url !== requestedUrl) {
      pendingInitialPostBody = null;
    }
    if (asking !== null && hostnameOf(details.url) !== asking.host) {
      cancelActiveQuestion();
    }
  });

  // The site first, so a long page title cannot push it out of sight.
  const showSite = () => {
    if (popup.isDestroyed()) return;
    const url = contents.getURL();
    const site = siteOf(url);
    const title = contents.getTitle();
    popup.setTitle(
      site === "" ? "Sign in" : title === "" || title === url ? site : `${site} · ${title}`,
    );
  };
  popup.on("page-title-updated", (event) => {
    event.preventDefault();
    showSite();
  });
  contents.on("did-navigate", () => {
    pendingInitialPostBody = null;
    showSite();
  });

  contents.setWindowOpenHandler((details) => {
    if (isSignInPopupRequest(details)) {
      return host.openPopup(details);
    }
    host.openInTab(details.url, details.disposition === "background-tab");
    return { action: "deny" };
  });
  // Paste matters here more than anywhere: this is where passwords go.
  contents.on("context-menu", (event, params) => {
    event.preventDefault();
    host.showContextMenu(contents, params);
  });

  host.report(popupId, requestedUrl, true);
  popup.once("closed", () => {
    cancelActiveQuestion();
    host.report(popupId, requestedUrl, false);
  });
}

/** The site an address shows, port included, or "" for one that is not a web page. */
export function siteOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.host : "";
  } catch {
    return "";
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;
}

/**
 * The browser sessions behind the in-app preview.
 *
 * One persistent partition per environment when sign-ins are shared, or per
 * project when they are not (see `previewPartitions.ts`). Either way a sign-in
 * happens once for everything sharing the partition, every tab and thread in
 * it shares it, and the agent driving a tab works inside that same signed-in
 * session rather than a blank one. Separate, two projects never share cookies
 * or storage, even when their dev servers use the same port. What a page may
 * visit stays its project's either way (`PreviewScopes.ts`).
 *
 * Kept separate from the app's own session: preview content is untrusted, and
 * it has no business reading Threadlines' cookies. `getSession` refuses any
 * partition that is not a preview partition, so nothing reachable from here
 * can configure or clear the app's session.
 *
 * Each session is configured the first time it is asked for, synchronously, and
 * `will-attach-webview` asks before the guest is created. A guest therefore
 * never loads a page in a session without the permission handlers and
 * spellchecker below.
 */

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Electron from "electron";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { isAppWindow } from "../electron/ElectronWindow.ts";
import { pageLoadUserAgent } from "./previewIdentity.ts";
import { choosePasskeyAccount } from "./previewPasskeys.ts";
import { isPreviewPartition } from "./previewPartitions.ts";
import * as PreviewPermissionPrompts from "./PreviewPermissionPrompts.ts";

export class PreviewSessionCreationError extends Schema.TaggedError<PreviewSessionCreationError>()(
  "PreviewSessionCreationError",
  { partition: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to create the preview browser session (partition ${this.partition}).`;
  }
}

export class PreviewPartitionRejectedError extends Schema.TaggedError<PreviewPartitionRejectedError>()(
  "PreviewPartitionRejectedError",
  { partition: Schema.String },
) {
  override get message(): string {
    return `Not a preview browser partition: ${this.partition}.`;
  }
}

export type PreviewSessionError = PreviewSessionCreationError | PreviewPartitionRejectedError;

export interface PreviewSessionShape {
  /**
   * The configured session for a preview partition. Synchronous, so it can run
   * inside `will-attach-webview`; configuration happens once per partition.
   */
  readonly getSession: (partition: string) => Effect.Effect<Electron.Session, PreviewSessionError>;
  /** Clears the HTTP cache only. The caller reloads whatever it is showing. */
  readonly clearCache: (partition: string) => Effect.Effect<void, PreviewSessionError>;
  /**
   * Clears HTTP `Cache` and/or V8 `Code Cache` without reloading open tabs or
   * touching cookies, IndexedDB, Local Storage, or Service Workers.
   */
  readonly clearDiskCaches: (
    partition: string,
    options: { readonly httpCache: boolean; readonly codeCache: boolean },
  ) => Effect.Effect<void, PreviewSessionError>;
  /** Preview partitions that currently have live non-destroyed webview guests. */
  readonly activePartitions: Effect.Effect<ReadonlySet<string>>;
  /**
   * Signs out: clears cookies and site storage, then reloads every open tab in
   * the partition so none keeps showing a signed-in page from memory.
   */
  readonly clearBrowsingData: (partition: string) => Effect.Effect<void, PreviewSessionError>;
  /**
   * Clears everything the partition holds (all storage types, cache, HTTP
   * auth) and reloads its open tabs. For forgetting a profile and for clearing
   * all browser data.
   */
  readonly clearAllData: (partition: string) => Effect.Effect<void, PreviewSessionError>;
  /**
   * Preview partitions with data on disk, whether or not anything remembers
   * handing them out: what "clear all" must reach even when a record of one
   * was never written.
   */
  readonly storedPartitions: Effect.Effect<ReadonlyArray<string>>;
}

export class PreviewSession extends Context.Service<PreviewSession, PreviewSessionShape>()(
  "@threadlines/desktop/preview/PreviewSession",
) {}

// The session keeps Electron's own user agent string on purpose: with
// Chromium's own brand list it makes a whole, honest name, which is what a
// page gives on Google's sites and wherever nothing else names it. The Chrome
// claim is made per page: see `previewIdentity.ts`.
function configurePreviewSession(
  previewSession: Electron.Session,
  permissionPrompts: PreviewPermissionPrompts.PreviewPermissionPromptsShape,
): void {
  // Page loads only, so no other request waits on this: each request of one,
  // redirects included, carries the name of the site it goes to.
  previewSession.webRequest.onBeforeSendHeaders(
    { urls: ["<all_urls>"], types: ["mainFrame"] },
    (details, callback) => {
      const userAgent = pageLoadUserAgent(details, previewSession.getUserAgent());
      callback(
        userAgent === null
          ? {}
          : { requestHeaders: { ...details.requestHeaders, "User-Agent": userAgent } },
      );
    },
  );
  previewSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes =
      "mediaTypes" in details && Array.isArray(details.mediaTypes)
        ? (details.mediaTypes.filter(
            (kind): kind is "audio" | "video" => kind === "audio" || kind === "video",
          ) as ReadonlyArray<"audio" | "video">)
        : undefined;
    permissionPrompts.requestPermission(contents, permission, callback, {
      requestingUrl: details.requestingUrl,
      ...(mediaTypes !== undefined && mediaTypes.length > 0 ? { mediaTypes } : {}),
    });
  });
  // Async clipboard writes consult the *check* handler rather than the request
  // handler, so both have to agree or copy buttons fail.
  previewSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const mediaType =
      "mediaType" in details &&
      (details.mediaType === "audio" ||
        details.mediaType === "video" ||
        details.mediaType === "unknown")
        ? details.mediaType
        : undefined;
    return permissionPrompts.checkPermission(
      contents,
      permission,
      requestingOrigin,
      mediaType === undefined ? undefined : { mediaType },
    );
  });
  // The partitioned session starts without any spellchecker configuration of
  // its own, so the note fields the annotate overlay injects never showed a
  // squiggle. The user's languages, narrowed to dictionaries that exist, with
  // US English as the fallback.
  previewSession.setSpellCheckerEnabled(true);
  const dictionaries = new Set(previewSession.availableSpellCheckerLanguages);
  const preferred = Electron.app
    .getPreferredSystemLanguages()
    .filter((language) => dictionaries.has(language));
  previewSession.setSpellCheckerLanguages(
    preferred.length > 0 ? preferred : dictionaries.has("en-US") ? ["en-US"] : [],
  );
  // Without a listener Electron cancels every passkey sign-in that finds the
  // user's passkeys, even just one (see `previewPasskeys.ts`).
  previewSession.on("select-webauthn-account", (_event, details, callback) =>
    choosePasskeyAccount(details, callback),
  );
}

/**
 * Whether a page runs in this session.
 *
 * Compared by storage path as well as identity: every preview partition is
 * persistent, so the path names the partition even if Electron ever hands out
 * a second wrapper for the same session.
 */
function runsIn(contents: Electron.WebContents, previewSession: Electron.Session): boolean {
  const pageSession = contents.session;
  return (
    pageSession === previewSession ||
    (previewSession.storagePath !== null && pageSession.storagePath === previewSession.storagePath)
  );
}

/** Guest pages running in this session. */
function previewGuestsIn(previewSession: Electron.Session): Electron.WebContents[] {
  return Electron.webContents
    .getAllWebContents()
    .filter(
      (contents) =>
        !contents.isDestroyed() &&
        contents.getType() === "webview" &&
        runsIn(contents, previewSession),
    );
}

function guestMatchesHosts(guest: Electron.WebContents, hosts: ReadonlyArray<string>): boolean {
  let hostname: string;
  try {
    hostname = new URL(guest.getURL()).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (hostname === "") return false;
  return hosts.some((raw) => {
    const target = raw.toLowerCase();
    return hostname === target || hostname.endsWith(`.${target}`);
  });
}

/** Reloads open preview webviews in `previewSession` (optionally scoped to matching hosts). */
export function reloadPreviewSessionGuests(
  previewSession: Electron.Session,
  options?: {
    readonly destroyPopups?: boolean;
    readonly hosts?: ReadonlyArray<string>;
  },
): void {
  const filterHosts = options?.hosts;
  for (const guest of previewGuestsIn(previewSession)) {
    if (filterHosts === undefined || guestMatchesHosts(guest, filterHosts)) {
      guest.reload();
    }
  }
  if (options?.destroyPopups === true) {
    // A sign-in pop-up is mid-way through signing in to what was just
    // cleared. Reloading it would carry on with a flow its opener no longer
    // matches, so it goes: destroyed, since a page can refuse a close.
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      if (!isAppWindow(window) && runsIn(window.webContents, previewSession)) {
        window.destroy();
      }
    }
  }
}

export const make = Effect.gen(function* () {
  const permissionPrompts = yield* PreviewPermissionPrompts.PreviewPermissionPrompts;
  const configured = new Map<string, Electron.Session>();

  const getSession = Effect.fn("PreviewSession.getSession")(function* (partition: string) {
    if (!isPreviewPartition(partition)) {
      return yield* new PreviewPartitionRejectedError({ partition });
    }
    const existing = configured.get(partition);
    if (existing !== undefined) {
      return existing;
    }
    return yield* Effect.try({
      try: () => {
        const previewSession = Electron.session.fromPartition(partition);
        configurePreviewSession(previewSession, permissionPrompts);
        configured.set(partition, previewSession);
        return previewSession;
      },
      catch: (cause) => new PreviewSessionCreationError({ partition, cause }),
    });
  });

  const run = (partition: string, action: () => Promise<void>) =>
    Effect.tryPromise({
      try: action,
      catch: (cause) => new PreviewSessionCreationError({ partition, cause }),
    });

  const reloadGuests = (previewSession: Electron.Session) =>
    Effect.sync(() => reloadPreviewSessionGuests(previewSession, { destroyPopups: true }));

  return PreviewSession.of({
    getSession,
    clearCache: Effect.fn("PreviewSession.clearCache")(function* (partition: string) {
      // Cache only: a stale bundle is a different complaint from being signed
      // in, and clearing both when asked for one loses work.
      const previewSession = yield* getSession(partition);
      yield* run(partition, () => previewSession.clearCache());
    }),
    clearDiskCaches: Effect.fn("PreviewSession.clearDiskCaches")(function* (
      partition: string,
      options: { readonly httpCache: boolean; readonly codeCache: boolean },
    ) {
      if (!options.httpCache && !options.codeCache) {
        return;
      }
      const previewSession = yield* getSession(partition);
      if (options.httpCache) {
        yield* run(partition, () => previewSession.clearCache());
      }
      if (options.codeCache) {
        yield* run(partition, () => previewSession.clearCodeCaches({}));
      }
    }),
    activePartitions: Effect.sync(() => {
      const active = new Set<string>();
      for (const [partition, previewSession] of configured) {
        if (previewGuestsIn(previewSession).length > 0) {
          active.add(partition);
        }
      }
      return active;
    }),
    clearBrowsingData: Effect.fn("PreviewSession.clearBrowsingData")(function* (partition: string) {
      const previewSession = yield* getSession(partition);
      yield* run(partition, () =>
        previewSession.clearStorageData({
          storages: ["cookies", "localstorage", "indexdb", "serviceworkers"],
        }),
      );
      yield* reloadGuests(previewSession);
    }),
    storedPartitions: Effect.sync(() => {
      try {
        // Electron keeps a persistent partition's data in a directory named
        // after it, under the app's user data.
        const directory = join(Electron.app.getPath("userData"), "Partitions");
        return readdirSync(directory)
          .map((name) => `persist:${name}`)
          .filter((partition) => isPreviewPartition(partition));
      } catch {
        return [];
      }
    }),
    clearAllData: Effect.fn("PreviewSession.clearAllData")(function* (partition: string) {
      const previewSession = yield* getSession(partition);
      yield* run(partition, () => previewSession.clearStorageData());
      yield* run(partition, () => previewSession.clearCache());
      yield* run(partition, () => previewSession.clearAuthCache());
      yield* reloadGuests(previewSession);
    }),
  });
}).pipe(Effect.withSpan("PreviewSession.make"));

export const layer = Layer.effect(PreviewSession, make);

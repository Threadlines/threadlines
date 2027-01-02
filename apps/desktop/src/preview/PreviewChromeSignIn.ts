/**
 * "Sign in with Chrome" for the in-app browser's tabs. What it does and keeps
 * to is in `liveChrome/ChromeSignIn.ts`; this connects it to the real tabs and
 * browsers.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Electron from "electron";

import { CdpClient } from "../liveChrome/CdpClient.ts";
import { ChromeSignIn, type ChromeSignInTab } from "../liveChrome/ChromeSignIn.ts";
import { discoverChromiumDebugEndpoints } from "../liveChrome/chromeDiscovery.ts";
import { makeThreadlinesOrigins } from "../liveChrome/threadlinesOrigins.ts";

export class PreviewChromeSignIn extends Context.Service<
  PreviewChromeSignIn,
  Pick<ChromeSignIn, "start" | "finish" | "cancel">
>()("@threadlines/desktop/preview/PreviewChromeSignIn") {}

function findTab(webContentsId: number): ChromeSignInTab | null {
  const contents = Electron.webContents.fromId(webContentsId);
  if (contents === undefined || contents.isDestroyed() || contents.getType() !== "webview") {
    return null;
  }
  return {
    history: () => ({
      urls: contents.navigationHistory.getAllEntries().map((entry) => entry.url),
      activeIndex: contents.navigationHistory.getActiveIndex(),
    }),
    cookies: contents.session.cookies,
    onClosed: (listener) => {
      contents.once("destroyed", listener);
      return () => contents.off("destroyed", listener);
    },
  };
}

export const layer = Layer.effect(
  PreviewChromeSignIn,
  Effect.gen(function* () {
    const threadlinesOrigins = yield* makeThreadlinesOrigins;
    const signIn = new ChromeSignIn({
      findTab,
      findBrowsers: () => discoverChromiumDebugEndpoints(),
      connect: (browser, signal) =>
        CdpClient.connect(browser.wsUrl, { browserLabel: browser.label, signal }),
      threadlinesOrigins: threadlinesOrigins.resolve,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => signIn.end()));
    return PreviewChromeSignIn.of(signIn);
  }),
);

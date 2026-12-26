/**
 * The browser panel for a run: real pages behind production's own browser
 * tools, so an agent can look at what it built as it would in a chat. It
 * covers what cases need; recordings, uploads and dialogs answer that the
 * panel can't do them.
 */
import {
  PreviewAutomationExecutionError,
  PreviewAutomationUnsupportedError,
  type PreviewAutomationOperation,
  type PreviewAutomationTarget,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PreviewAutomationBroker } from "../../src/preview/PreviewAutomationBroker.ts";

interface PanelLocator {
  readonly first: () => PanelLocator;
  readonly click: (options: { readonly timeout: number }) => Promise<void>;
  readonly dblclick: (options: { readonly timeout: number }) => Promise<void>;
  readonly hover: (options: { readonly timeout: number }) => Promise<void>;
  readonly fill: (text: string, options: { readonly timeout: number }) => Promise<void>;
  readonly pressSequentially: (text: string) => Promise<void>;
  readonly press: (key: string) => Promise<void>;
  readonly selectOption: (values: ReadonlyArray<string>) => Promise<unknown>;
  readonly scrollIntoViewIfNeeded: (options: { readonly timeout: number }) => Promise<void>;
  readonly waitFor: (options: { readonly timeout: number }) => Promise<void>;
  readonly screenshot: () => Promise<Buffer>;
  readonly ariaSnapshot: (options: { readonly mode: "ai" }) => Promise<string>;
}

/** The part of a Playwright page used here; the server doesn't depend on it. */
export interface PanelPage {
  readonly url: () => string;
  readonly title: () => Promise<string>;
  readonly viewportSize: () => { readonly width: number; readonly height: number } | null;
  readonly setViewportSize: (size: { width: number; height: number }) => Promise<void>;
  readonly goto: (url: string, options: { readonly waitUntil: "load" }) => Promise<unknown>;
  readonly reload: () => Promise<unknown>;
  readonly goBack: () => Promise<unknown>;
  readonly goForward: () => Promise<unknown>;
  readonly locator: (selector: string) => PanelLocator;
  readonly getByText: (text: string) => PanelLocator;
  readonly evaluate: (script: string) => Promise<unknown>;
  readonly waitForURL: (
    match: (url: URL) => boolean,
    options: { readonly timeout: number },
  ) => Promise<void>;
  readonly emulateMedia: (options: { readonly colorScheme: "light" | "dark" }) => Promise<void>;
  readonly screenshot: (options?: { readonly fullPage: boolean }) => Promise<Buffer>;
  readonly ariaSnapshot: (options: { readonly mode: "ai" }) => Promise<string>;
  readonly mouse: {
    readonly move: (x: number, y: number) => Promise<void>;
    readonly click: (x: number, y: number) => Promise<void>;
    readonly down: () => Promise<void>;
    readonly up: () => Promise<void>;
    readonly wheel: (x: number, y: number) => Promise<void>;
  };
  readonly keyboard: { readonly press: (key: string) => Promise<void> };
  readonly route: (
    matches: (url: URL) => boolean,
    handle: (route: { readonly abort: () => Promise<void> }) => Promise<void>,
  ) => Promise<void>;
  readonly on: (
    event: "console",
    listener: (message: { readonly type: () => string; readonly text: () => string }) => void,
  ) => void;
  readonly close: () => Promise<void>;
}

const VIEWPORT = { width: 1024, height: 768 };
const TIMEOUT = { timeout: 5_000 };

interface Input {
  readonly tabId?: string;
  readonly url?: string;
  readonly target?: PreviewAutomationTarget;
  readonly from?: PreviewAutomationTarget;
  readonly to?: PreviewAutomationTarget;
  readonly text?: string;
  readonly key?: string;
  readonly modifiers?: ReadonlyArray<string>;
  readonly clear?: boolean;
  readonly submit?: boolean;
  readonly doubleClick?: boolean;
  readonly values?: ReadonlyArray<string>;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly expression?: string;
  readonly urlContains?: string;
  readonly timeoutMs?: number;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly colorScheme?: "light" | "dark";
  readonly action?: "back" | "forward" | "reload";
  readonly fullPage?: boolean;
  readonly selector?: string;
  readonly ref?: string;
  readonly index?: number;
}

export function makeBrowserPanel(
  newPage: (viewport: typeof VIEWPORT) => Promise<PanelPage>,
  /** The browser isn't in the run's sandbox: the only files it opens are in here. */
  rootDir: string,
): Layer.Layer<PreviewAutomationBroker> {
  interface Tab {
    readonly id: string;
    readonly page: PanelPage;
    readonly console: Array<{ readonly level: string; readonly text: string; readonly at: string }>;
  }
  const tabs: Array<Tab> = [];
  let active: string | undefined;

  const openTab = async (url: string | undefined): Promise<Tab> => {
    const page = await newPage(VIEWPORT);
    await page.route(
      ({ protocol, pathname }) =>
        protocol === "file:" && !decodeURIComponent(pathname).startsWith(`${rootDir}/`),
      (route) => route.abort(),
    );
    const tab: Tab = { id: `tab-${tabs.length + 1}`, page, console: [] };
    page.on("console", (message) => {
      tab.console.push({
        level: message.type(),
        text: message.text(),
        at: new Date().toISOString(),
      });
    });
    tabs.push(tab);
    active = tab.id;
    if (url !== undefined) await page.goto(url, { waitUntil: "load" });
    return tab;
  };
  const tabFor = (input: Input): Tab => {
    const tab = tabs.find((entry) => entry.id === (input.tabId ?? active));
    if (tab === undefined) throw new Error("no page is open; open one with browser_open_tab");
    return tab;
  };
  const status = async ({ id, page }: Tab) => ({
    tabId: id,
    url: page.url(),
    title: await page.title(),
    loading: false,
    ...(page.viewportSize() ?? VIEWPORT),
  });
  const listing = async () => ({
    tabs: await Promise.all(
      tabs.map(async ({ id, page }) => ({
        id,
        title: await page.title(),
        url: page.url(),
        active: id === active,
        agent: id === active,
      })),
    ),
    panelOpen: tabs.length > 0,
  });
  const find = (page: PanelPage, target: PreviewAutomationTarget): PanelLocator => {
    if ("ref" in target) return page.locator(`aria-ref=${target.ref}`);
    if ("selector" in target) return page.locator(target.selector).first();
    if ("text" in target) return page.getByText(target.text).first();
    if ("locator" in target) return page.locator(target.locator).first();
    throw new Error("a point is not an element; name one with a ref or a selector");
  };
  const picture = async (
    png: Buffer,
    size: { readonly width: number; readonly height: number },
  ) => ({
    data: png.toString("base64"),
    ...size,
    mimeType: "image/png" as const,
  });

  const act = async (operation: PreviewAutomationOperation, input: Input): Promise<unknown> => {
    switch (operation) {
      case "openTab":
        return status(await openTab(input.url));
      case "tabs":
        return listing();
      case "selectTab":
        active = input.tabId ?? tabs[input.index ?? 0]?.id;
        return listing();
      case "closeTab": {
        const tab = tabFor(input);
        tabs.splice(tabs.indexOf(tab), 1);
        await tab.page.close();
        active = tabs.at(-1)?.id;
        return listing();
      }
      case "navigate": {
        const tab = tabs.length === 0 ? await openTab(undefined) : tabFor(input);
        await tab.page.goto(input.url!, { waitUntil: "load" });
        return status(tab);
      }
    }
    const tab = tabFor(input);
    const { page } = tab;
    switch (operation) {
      case "status":
        return status(tab);
      case "history":
        await { back: page.goBack, forward: page.goForward, reload: page.reload }[
          input.action!
        ].call(page);
        return status(tab);
      case "snapshot": {
        const scope = input.ref !== undefined ? { ref: input.ref } : { selector: input.selector! };
        const tree =
          input.ref === undefined && input.selector === undefined
            ? await page.ariaSnapshot({ mode: "ai" })
            : await find(page, scope).ariaSnapshot({ mode: "ai" });
        const console_ = tab.console.map(({ level, text }) => ({ level, text }));
        return { ...(await status(tab)), page: tree, console: console_, networkFailures: [] };
      }
      case "click":
        if ("point" in input.target!) {
          await page.mouse.click(input.target.point.x, input.target.point.y);
        } else if (input.doubleClick) await find(page, input.target!).dblclick(TIMEOUT);
        else await find(page, input.target!).click(TIMEOUT);
        return status(tab);
      case "move":
        if ("point" in input.target!) {
          await page.mouse.move(input.target.point.x, input.target.point.y);
        } else await find(page, input.target!).hover(TIMEOUT);
        return status(tab);
      case "type": {
        const field = find(page, input.target!);
        if (input.clear) await field.fill(input.text!, TIMEOUT);
        else {
          await field.click(TIMEOUT);
          await field.pressSequentially(input.text!);
        }
        if (input.submit) await field.press("Enter");
        return status(tab);
      }
      case "select":
        await find(page, input.target!).selectOption(input.values!);
        return status(tab);
      case "press":
        await page.keyboard.press([...(input.modifiers ?? []), input.key!].join("+"));
        return status(tab);
      case "scroll":
        if (input.target) await find(page, input.target).scrollIntoViewIfNeeded(TIMEOUT);
        else await page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? 0);
        return status(tab);
      case "waitFor": {
        const limit = { timeout: input.timeoutMs ?? 10_000 };
        if (input.target) await find(page, input.target).waitFor(limit);
        if (input.text) await page.getByText(input.text).first().waitFor(limit);
        if (input.urlContains) {
          const part = input.urlContains;
          await page.waitForURL((url) => url.href.includes(part), limit);
        }
        return status(tab);
      }
      case "evaluate":
        return { result: (await page.evaluate(input.expression!)) ?? null };
      case "resize":
        await page.setViewportSize({
          width: input.width ?? VIEWPORT.width,
          height: input.height ?? VIEWPORT.height,
        });
        return status(tab);
      case "setAppearance":
        await page.emulateMedia({ colorScheme: input.colorScheme! });
        return status(tab);
      case "console":
        return { tabId: tab.id, total: tab.console.length, entries: tab.console };
      case "screenshot": {
        if (input.target) {
          const png = await find(page, input.target).screenshot();
          return picture(png, { width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
        }
        const png = await page.screenshot({ fullPage: input.fullPage === true });
        return picture(png, { width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
      }
    }
    return undefined;
  };

  return Layer.mock(PreviewAutomationBroker)({
    hasHost: () => Effect.succeed(true),
    hasRemoteHost: () => Effect.succeed(false),
    invoke: ({ operation, input }) =>
      Effect.tryPromise({
        try: () => act(operation, (input ?? {}) as Input),
        catch: (error) =>
          new PreviewAutomationExecutionError({
            operation,
            detail: (error instanceof Error ? error.message : String(error)).split("\n")[0]!,
          }),
      }).pipe(
        Effect.flatMap((result) =>
          result === undefined
            ? Effect.fail(new PreviewAutomationUnsupportedError({ operation }))
            : Effect.succeed(result),
        ),
      ),
  });
}

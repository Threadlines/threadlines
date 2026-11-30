/**
 * Renders the marketing site's share images: the picture a link shows on X,
 * Slack, iMessage and Discord.
 *
 *   vp run marketing:share-images
 *
 * Starts the marketing site's dev server in this process (the artboards in
 * apps/marketing/src/share/ exist only there), and saves each card at 2x as a
 * 2400x1260 PNG: the main one over apps/marketing/public/og.png (also the
 * README's picture) and one per agent page in public/og/<slug>.png. It also
 * writes GitHub's social preview, docs/brand/social/github-social-preview.png
 * (1280x640, uploaded by hand in the repo's settings).
 *
 * Re-run after changing the cards' words, the agents, their logos or colors,
 * the hero window or the threads' drawing; then bump SHARE_IMAGE_VERSION in
 * apps/marketing/src/lib/site.ts so link previews fetch the new pictures.
 *
 * Uses the Playwright that apps/web's browser tests install
 * (`vp run --filter @threadlines/web test:browser:install`).
 */
import { mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const marketing = join(here, "..", "apps", "marketing");
const publicDirectory = join(marketing, "public");
const githubPreview = join(here, "..", "docs", "brand", "social", "github-social-preview.png");
/** Matches SHARE_IMAGE_MAX_BYTES in apps/marketing/src/lib/shareImages.ts. */
const MAX_BYTES = 900 * 1024;
/** Card art waits for the page to go idle; this is plenty on a laptop. */
const READY_TIMEOUT_MS = 60_000;

/** The few Playwright calls this script makes, typed here: it isn't a dependency of scripts/. */
interface Page {
  goto(url: string, options: { waitUntil: "load" }): Promise<unknown>;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  /** An expression evaluated in the page (this package has no DOM types). */
  waitForFunction(expression: string, arg: null, options: { timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(options: {
    path: string;
    type: "png";
    clip?: { x: number; y: number; width: number; height: number };
  }): Promise<Uint8Array>;
  on(event: "pageerror", listener: (error: Error) => void): void;
  close(): Promise<void>;
}
interface Browser {
  newPage(options: {
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
    colorScheme: "dark";
    reducedMotion: "reduce";
  }): Promise<Page>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: { launch(options?: object): Promise<Browser> };
}
/** Astro's own dev server, run in this process. */
interface AstroDevServer {
  stop(): Promise<void>;
}
interface Astro {
  dev(options: {
    root: string;
    logLevel: "warn";
    server: { host: string; port: number };
  }): Promise<AstroDevServer>;
}

const playwright = createRequire(join(here, "..", "apps", "web", "package.json"))(
  "playwright",
) as Playwright;
const astroEntry = createRequire(join(marketing, "package.json")).resolve("astro");
const astro = (await import(pathToFileURL(astroEntry).href)) as Astro;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = await astro.dev({
  root: marketing,
  logLevel: "warn",
  server: { host: "127.0.0.1", port },
});
let browser: Browser | null = null;
try {
  const cards = (await (await fetch(`${base}/share/cards.json`)).json()) as {
    id: string;
    file: string;
  }[];
  browser = await playwright.chromium.launch();
  const sizes: [string, number][] = [];
  for (const card of cards) {
    const shots: {
      path: string;
      scale: number;
      clip?: { x: number; y: number; width: number; height: number };
    }[] = [{ path: join(publicDirectory, card.file), scale: 2 }];
    // GitHub's preview: the main card cropped to 2:1 around its middle, at 1280x640.
    if (card.id === "main") {
      shots.push({
        path: githubPreview,
        scale: 1280 / 1200,
        clip: { x: 0, y: 15, width: 1200, height: 600 },
      });
    }
    for (const shot of shots) {
      const page = await browser.newPage({
        viewport: { width: 1200, height: 630 },
        deviceScaleFactor: shot.scale,
        colorScheme: "dark",
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${base}/share/${card.id}`, { waitUntil: "load" });
      await page.waitForSelector("[data-share-card][data-drawn]", { timeout: READY_TIMEOUT_MS });
      // The window's theme art draws once the page is idle: the picture waits for it.
      await page.waitForFunction(
        `document.querySelector("[data-hero-window]")?.dataset.art === "live"`,
        null,
        { timeout: READY_TIMEOUT_MS },
      );
      await page.waitForTimeout(500);
      if (errors.length > 0) throw new Error(`${card.id}: ${errors.join("; ")}`);
      mkdirSync(dirname(shot.path), { recursive: true });
      await page.screenshot({
        path: shot.path,
        type: "png",
        ...(shot.clip ? { clip: shot.clip } : {}),
      });
      await page.close();
      sizes.push([shot.path, statSync(shot.path).size]);
    }
  }
  for (const [path, bytes] of sizes)
    console.log(`${(bytes / 1024).toFixed(0).padStart(4)} KB  ${path}`);
  const tooBig = sizes.filter(([, bytes]) => bytes > MAX_BYTES);
  if (tooBig.length > 0) {
    throw new Error(`Over ${MAX_BYTES / 1024} KB: ${tooBig.map(([path]) => path).join(", ")}`);
  }
  console.log("Now bump SHARE_IMAGE_VERSION in apps/marketing/src/lib/site.ts.");
} finally {
  await browser?.close();
  await server.stop();
}

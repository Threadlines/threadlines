#!/usr/bin/env node
// @effect-diagnostics globalConsole:off globalTimers:off nodeBuiltinImport:off
/**
 * The marketing site's app pictures (apps/marketing/public/Screenshots/app),
 * each in its scene's theme, taken in the running Marketing Capture Studio:
 *
 *   node scripts/fixtures/marketing-studio/take-stills.ts            # every picture
 *   node scripts/fixtures/marketing-studio/take-stills.ts picker-fx  # some of them
 *
 * Each picture is a scene in capture-scenes.json (its theme and Glass) plus
 * the steps `prepare` can't express, done here: the Rooms story staged with no
 * agent running (docs/marketing/rooms-launch/source/take.ts, held at a mark),
 * the model picker opened on one agent's tab, or the first-run setup screen.
 * For each: `marketing-media.ts prepare`, the steps, a clean frame (no notice,
 * pointer, hover or text cursor), `marketing-media.ts still` (the master in
 * Captures/Masters), then the 2400px WebP the site serves. Look at every master
 * before publishing: anything personal means deleting it, not cropping.
 *
 * Uses the Playwright that apps/web's browser tests install and the sharp the
 * marketing site builds with.
 */
import * as ChildProcess from "node:child_process";
import * as FileSystem from "node:fs";
import { createRequire } from "node:module";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";

const here = NodePath.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(here, "..", "..", "..");
const STORY_DIR = NodePath.join(REPO_ROOT, "docs/marketing/rooms-launch/source");
const PUBLIC_DIR = NodePath.join(REPO_ROOT, "apps/marketing/public/Screenshots/app");
const STUDIO_ROOT = "/Users/Shared/Threadlines Marketing Studio";
const MASTERS_DIR = NodePath.join(STUDIO_ROOT, "Captures/Masters");
const HOLD_FILE = "/tmp/rooms-promo/hold";
const DEBUG_URL = "http://127.0.0.1:9223";
const RENDERER = "http://127.0.0.1:6066";
/** The site's pictures are 2400px wide; the masters are 3200. */
const WEBP_WIDTH = 2400;
const WEBP_QUALITY = 74;

interface Picture {
  /** The file name the site uses, without `.webp`. */
  readonly name: string;
  readonly scene: string;
  /** Which staged story take.ts runs (defaults to "rooms"). */
  readonly story?: "rooms" | "child-threads";
  /** Hold the story at this mark (take.ts `PROMO_HOLD_AT`). */
  readonly holdAt?: string;
  /** Open the model picker on the tab whose name starts with this. */
  readonly pickerTab?: string;
  /** Open the first-run setup screen (Settings › Providers › Open setup). */
  readonly setup?: boolean;
  /** WebP quality, when the art behind a whole conversation needs a lower one to stay small. */
  readonly quality?: number;
}

export const PICTURES: ReadonlyArray<Picture> = [
  // Sol has answered on the side and Opus works on: the old picture's moment.
  { name: "two-agents", scene: "still-two-agents", holdAt: "repro", quality: 60 },
  {
    name: "child-threads-dark",
    scene: "still-child-threads-dark",
    story: "child-threads",
    holdAt: "report-payments",
    quality: 74,
  },
  {
    name: "child-threads-light",
    scene: "still-child-threads-light",
    story: "child-threads",
    holdAt: "report-payments",
    quality: 74,
  },
  {
    name: "child-threads-live",
    scene: "still-child-threads-live",
    story: "child-threads",
    holdAt: "report-payments",
    quality: 60,
  },
  {
    name: "codex-checks-claude",
    scene: "still-codex-checks-claude",
    holdAt: "sol-done",
    quality: 60,
  },
  { name: "onboarding", scene: "still-onboarding", setup: true },
  { name: "picker-claude", scene: "still-picker-claude", holdAt: "sol-done", pickerTab: "Claude" },
  { name: "picker-muse", scene: "still-picker-muse", holdAt: "sol-done", pickerTab: "Muse" },
  {
    name: "picker-opencode",
    scene: "still-picker-opencode",
    holdAt: "sol-done",
    pickerTab: "OpenCode",
  },
  { name: "picker-fx", scene: "still-picker-fx", holdAt: "sol-done", pickerTab: "fx" },
  { name: "picker-grok", scene: "still-picker-grok", holdAt: "sol-done", pickerTab: "Grok Build" },
  { name: "picker-pi", scene: "still-picker-pi", holdAt: "sol-done", pickerTab: "Pi" },
  {
    name: "picker-antigravity",
    scene: "still-picker-antigravity",
    holdAt: "sol-done",
    pickerTab: "Antigravity",
  },
];

/** The few Playwright calls this script makes, typed here: it isn't a dependency of scripts/. */
interface Locator {
  first(): Locator;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  click(options?: { timeout?: number }): Promise<void>;
  waitFor(options?: { timeout?: number }): Promise<void>;
}
interface Page {
  url(): string;
  locator(selector: string): Locator;
  evaluate<R>(expression: string): Promise<R>;
  waitForTimeout(ms: number): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  mouse: { move(x: number, y: number, options?: { steps?: number }): Promise<void> };
}
interface Browser {
  contexts(): Array<{ pages(): Page[] }>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: { connectOverCDP(url: string): Promise<Browser> };
}
interface Sharp {
  (input: string): {
    resize(options: { width: number }): {
      webp(options: { quality: number; effort: number }): {
        toFile(path: string): Promise<{ size: number }>;
      };
    };
  };
}

const playwright = createRequire(NodePath.join(REPO_ROOT, "apps/web/package.json"))(
  "playwright",
) as Playwright;
const sharp = createRequire(NodePath.join(REPO_ROOT, "apps/marketing/package.json"))(
  "sharp",
) as Sharp;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function media(command: "prepare" | "still", scene: string): void {
  const result = ChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(REPO_ROOT, "scripts/marketing-media.ts"), command, "--scene", scene],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error(`marketing-media ${command} failed for ${scene}.`);
}

async function rendererPage(): Promise<{ browser: Browser; page: Page }> {
  const browser = await playwright.chromium.connectOverCDP(DEBUG_URL);
  const page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((candidate) => candidate.url().startsWith(RENDERER));
  if (!page)
    throw new Error("The studio's window isn't open: launch it with `vp run marketing:studio`.");
  return { browser, page };
}

/**
 * Starts the Rooms story with no agent running (take.ts) and waits until it
 * holds at `mark`. Returns the take, to be released after the picture.
 */
async function holdStory(
  mark: string,
  story: "rooms" | "child-threads" = "rooms",
): Promise<ChildProcess.ChildProcess> {
  FileSystem.rmSync(HOLD_FILE, { force: true });
  const args = ["take.ts", `still-${mark}`, "--rehearse", "--keep-theme"];
  if (story !== "rooms") args.push(`--story=${story}`);
  const take = ChildProcess.spawn(process.execPath, args, {
    cwd: STORY_DIR,
    env: { ...process.env, PROMO_HOLD_AT: mark },
    stdio: "inherit",
  });
  for (let waited = 0; !FileSystem.existsSync(HOLD_FILE); waited += 250) {
    if (take.exitCode !== null) throw new Error(`The story ended before ${mark}.`);
    if (waited > 180_000) throw new Error(`The story never reached ${mark}.`);
    await wait(250);
  }
  // The story holds at its next pause after the mark: let that turn settle.
  await wait(3_000);
  return take;
}

async function releaseStory(take: ChildProcess.ChildProcess): Promise<void> {
  FileSystem.rmSync(HOLD_FILE, { force: true });
  // The take deletes its thread and reloads the window on its way out.
  if (take.exitCode === null) await new Promise((resolve) => take.once("exit", resolve));
}

const PICKER = '[data-slot="popover-popup"][role="dialog"]';

/** The picker as it stands: open and visible, the selected tab's name, and its model rows. */
async function pickerState(page: Page): Promise<{ open: boolean; tab: string; rows: number }> {
  return page.evaluate(`(() => {
    const picker = [...document.querySelectorAll(${JSON.stringify(PICKER)})].find((element) => {
      const box = element.getBoundingClientRect();
      return !element.hidden && box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden";
    });
    if (!picker) return { open: false, tab: "", rows: 0 };
    const tab = picker.querySelector('[role="tab"][aria-selected="true"]');
    const rows = [...picker.querySelectorAll('[role="option"]')].filter((row) => row.getBoundingClientRect().height > 0);
    return {
      open: true,
      tab: (tab?.getAttribute("aria-label") || tab?.textContent || "").trim(),
      rows: rows.length,
    };
  })()`);
}

/** A picker picture needs the picker open on `tab`, with models listed. */
async function assertPicker(page: Page, tab: string, when: string): Promise<void> {
  const state = await pickerState(page);
  if (!state.open || !state.tab.startsWith(tab) || state.rows === 0) {
    throw new Error(
      `The ${tab} picker isn't showing ${when}: ${state.open ? `open on "${state.tab}" with ${state.rows} rows` : "closed"}.`,
    );
  }
}

async function openPicker(page: Page, tab: string): Promise<void> {
  await page
    .locator('[data-chat-composer-form="true"] [data-chat-provider-model-picker]')
    .first()
    .click();
  await page.locator(PICKER).first().waitFor({ timeout: 5_000 });
  // A tab is named by its agent: an aria-label, or its text once it is the open one.
  await page
    .locator(
      `${PICKER} [role="tab"][aria-label^="${tab}"], ${PICKER} [role="tab"]:has-text("${tab}")`,
    )
    .first()
    .click();
  await page.waitForTimeout(600);
  // Opening the list highlights a row (its keyboard position), and in a room that row shows a
  // "Switch … to this" chip that cuts its name short. A pointer passing over a row and out of
  // the list clears the highlight, as it would for a user.
  const row = await page.locator(`${PICKER} [role="option"]`).first().boundingBox();
  if (row) {
    await page.mouse.move(row.x + 40, row.y + row.height / 2, { steps: 4 });
    await page.mouse.move(row.x + 40, row.y - 140, { steps: 6 });
    await page.waitForTimeout(300);
  }
  await assertPicker(page, tab, "after clearing the highlight");
}

/** What the start screen reads from the agents' history: the studio's own projects, never the real one. */
const SETUP_FOLDERS = [
  { name: "Orbit", agent: "claudeAgent", minutesAgo: 35 },
  { name: "threadlines", agent: "claudeAgent", minutesAgo: 2 * 60 },
  { name: "Northstar", agent: "codex", minutesAgo: 3 * 60 },
  { name: "Lumen", agent: "claudeAgent", minutesAgo: 26 * 60 },
];

/** The agents are the real installs, so their history names real projects: the page never asks for it. */
async function useStudioFolders(page: Page): Promise<void> {
  await page.evaluate(`(async () => {
    const { ensureLocalApi } = await import("/src/localApi.ts");
    const folders = ${JSON.stringify(SETUP_FOLDERS)}.map(({ name, agent, minutesAgo }) => ({
      path: ${JSON.stringify(STUDIO_ROOT)} + "/" + name,
      agent,
      lastUsedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    }));
    ensureLocalApi().server.listRecentAgentFolders = async () => ({ folders });
    window.studioFoldersOnly = true;
  })()`);
}

/** A new install hasn't picked a model: the first message box shows the agent's default, not the studio's last pick. */
async function forgetLastModel(page: Page): Promise<void> {
  await page.evaluate(`(async () => {
    const { useComposerDraftStore } = await import("/src/composerDraftStore.ts");
    useComposerDraftStore.setState({ stickyModelSelectionByProvider: {}, stickyActiveProvider: null });
  })()`);
}

async function openSetup(page: Page): Promise<void> {
  await useStudioFolders(page);
  await forgetLastModel(page);
  await page.evaluate(`location.hash = "#/settings/providers"`);
  await page.locator('button:has-text("Open setup"), a:has-text("Open setup")').first().click();
  await page.locator('text="What should we work on?"').first().waitFor({ timeout: 10_000 });
  await page.locator('button:has-text("See all agents")').first().click();
  // The site says every agent works: a row that isn't ready (an agent needing an update) can't ship.
  const unready = await page.evaluate<number>(
    `(document.body.innerText.match(/Unavailable|Not installed|Sign in|Turn on/g) ?? []).length`,
  );
  if (unready > 0)
    throw new Error("An agent on the setup screen isn't ready; fix it in the studio first.");
  // The list names the accounts, and pushes the projects and the first message off the page.
  await page.locator('button:has-text("Hide agents")').first().click();
  // The agents' threads at the top draw themselves in.
  await page.waitForTimeout(3_000);
  // A reload since useStudioFolders would have read the real history.
  const studioOnly = await page.evaluate<boolean>(
    `window.studioFoldersOnly === true &&
      [...document.querySelectorAll('[data-testid="start-project-row"][title]')]
        .every((row) => row.title.startsWith(${JSON.stringify(`${STUDIO_ROOT}/`)}))`,
  );
  if (!studioOnly) throw new Error("The setup screen may list a real project from this computer.");
}

/**
 * Real account numbers never reach a picture: a model's own usage ("25% of
 * week" in the picker) and the sidebar's usage meter, hidden as take.ts hides
 * the meter. And no notice.
 */
const CAPTURE_STYLE = `[data-model-usage-limit]{display:none!important}
  li:has(> [data-testid=sidebar-usage-meter]){display:none!important}
  [data-slot=toast-viewport]{display:none!important}`;

/** No notice, real usage, drawn pointer, hover or text cursor in the picture. */
async function cleanFrame(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    document.getElementById("capture-still-style")?.remove();
    const style = document.createElement("style");
    style.id = "capture-still-style";
    style.textContent = ${JSON.stringify(CAPTURE_STYLE)};
    document.head.append(style);
    for (const toast of document.querySelectorAll('[data-type][role="dialog"]')) {
      toast.querySelector('button[aria-label="Dismiss notification"]')?.click();
    }
    document.getElementById("capture-pointer")?.style.setProperty("display", "none");
    if (!document.activeElement?.closest('[role="dialog"]')) document.activeElement?.blur?.();
    return true;
  })()`);
  await page.mouse.move(1598, 470);
  await page.waitForTimeout(700);
  const leaks = await page.evaluate<string[]>(`(() => {
    const text = document.body.innerText;
    return [/\\d+% of (week|day|month)/, /\\d+% used/].filter((pattern) => pattern.test(text)).map(String);
  })()`);
  if (leaks.length > 0) throw new Error(`Real usage would be in the picture: ${leaks.join(", ")}`);
  const emails = await page.evaluate<number>(
    `(document.body.innerText.match(/[\\w.+-]+@[\\w-]+\\.[a-z]{2,}/gi) ?? []).length`,
  );
  if (emails > 0) throw new Error("An email address would be in the picture.");
  // A hovered model row shows a "Switch … to this" chip that cuts its name short.
  const hovered = await page.evaluate<string[]>(`(() => {
    const picker = document.querySelector(${JSON.stringify(PICKER)});
    if (!picker) return [];
    return [...picker.querySelectorAll("*")]
      .filter((element) => element.childElementCount === 0 && /^Switch .+ to this$/.test(element.textContent.trim()))
      .filter((element) => element.getBoundingClientRect().width > 0)
      .map((element) => {
        const row = element.closest("[data-highlighted], [aria-selected], [role=option], button") ?? element;
        return [row.matches(":hover") ? "hover" : "not hover", [...row.attributes].map((a) => a.name).join(" ")].join(": ");
      });
  })()`);
  if (hovered.length > 0) throw new Error(`A model row is highlighted: ${hovered.join("; ")}`);
}

async function take(picture: Picture): Promise<void> {
  console.log(`\n${picture.name}: ${picture.scene}`);
  media("prepare", picture.scene);
  const { browser, page } = await rendererPage();
  let story: ChildProcess.ChildProcess | null = null;
  try {
    if (picture.holdAt !== undefined) story = await holdStory(picture.holdAt, picture.story);
    if (picture.pickerTab !== undefined) await openPicker(page, picture.pickerTab);
    if (picture.setup) await openSetup(page);
    await cleanFrame(page);
    // The still is taken by another process: check the picker on both sides of it, so a picker
    // that closed in between (Escape, a click outside) can't make a picture without it.
    if (picture.pickerTab !== undefined)
      await assertPicker(page, picture.pickerTab, "before the still");
    media("still", picture.scene);
    if (picture.pickerTab !== undefined)
      await assertPicker(page, picture.pickerTab, "after the still");
  } finally {
    if (picture.pickerTab !== undefined) await page.keyboard.press("Escape").catch(() => {});
    if (picture.setup) {
      await page
        .locator('button:has-text("Close")')
        .first()
        .click({ timeout: 3_000 })
        .catch(() => {});
    }
    if (story) await releaseStory(story);
    await browser.close().catch(() => {});
  }
  const master = NodePath.join(MASTERS_DIR, `${picture.scene}.png`);
  const output = NodePath.join(PUBLIC_DIR, `${picture.name}.webp`);
  const before = FileSystem.existsSync(output) ? FileSystem.statSync(output).size : null;
  const { size } = await sharp(master)
    .resize({ width: WEBP_WIDTH })
    .webp({ quality: picture.quality ?? WEBP_QUALITY, effort: 6 })
    .toFile(output);
  const ratio = before === null ? "new" : `${(size / before).toFixed(2)}x the old file`;
  console.log(`${picture.name}.webp: ${(size / 1024).toFixed(0)} KB (${ratio})`);
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !PICTURES.some((picture) => picture.name === name));
if (unknown.length > 0) throw new Error(`Unknown pictures: ${unknown.join(", ")}`);
for (const picture of PICTURES) {
  if (wanted.length === 0 || wanted.includes(picture.name)) await take(picture);
}

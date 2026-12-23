// Records the Rooms promo take in the Marketing Capture Studio
// (`node scripts/marketing-studio.ts launch`, CDP on 9223, renderer on 6066).
//
// The thread is created on the studio server (nothing runs for it there); every
// later command for it, the user's clicks included, is caught in the renderer
// and decided by engine.ts, so no provider runs and no quota is spent.
//
//   node take.ts <name>             record a take to /tmp/rooms-promo/takes/<name>
//   node take.ts <name> --rehearse  same, without recording frames
//   node take.ts --cleanup          delete every promo thread from the studio
//   --story=child-threads           record the 0.6.0 story (story-child-threads.ts);
//                                   the default is the 0.5.0 Rooms story (story.ts)
//   --story=themes                  record the 0.10.0 story (story-themes.ts);
//                                   PROMO_THEMES_DIR holds its theme files
//   --story=clips --clip=<name>     record a short clip for the app's "What's new"
//                                   (story-clips.ts)
//   --story=fleet                   record the 0.8.0 story (story-fleet.ts) on two
//                                   computers: the studio and a second server
//                                   added to it as "Windows PC" (--pc-label)
//                                   whose home is --pc-home
//   --viewport=480x800              lay the app out at that size (the tall take)
//   PROMO_DEBUG=1                   log every command the app sends for the thread
//   --keep-theme                    keep the studio's theme (a showcase theme the capture
//                                   pipeline put on) instead of switching to Dark
//   PROMO_HOLD_AT=<mark>            at that mark, write /tmp/rooms-promo/hold and
//                                   wait (at the story's next pause) until it is
//                                   deleted: time to take stills of that moment
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createEngine, root } from "./engine.ts";

const STUDIO = "/Users/Shared/Threadlines Marketing Studio/";
const RENDERER = "http://127.0.0.1:6066";
const SCALE = 2;

const args = process.argv.slice(2);
const cleanupOnly = args.includes("--cleanup");
const rehearse = args.includes("--rehearse");
const keepTheme = args.includes("--keep-theme");
const takeName = args.find((arg) => !arg.startsWith("--")) ?? `take-${Date.now()}`;

/**
 * The stories this recorder plays. A story whose threads include ones the
 * studio server never hears of (child threads) sets `isolated`: every thread
 * of the take is then answered by the engine alone, for commands and for
 * thread detail, and its studio fixtures are set up and removed around the take.
 */
const STORIES = {
  rooms: { module: "./story.ts", isolated: false, remote: false },
  "child-threads": { module: "./story-child-threads.ts", isolated: true, remote: false },
  fleet: { module: "./story-fleet.ts", isolated: true, remote: true },
  themes: { module: "./story-themes.ts", isolated: true, remote: false },
  clips: { module: "./story-clips.ts", isolated: true, remote: false },
} as const;
const storyName = (args.find((arg) => arg.startsWith("--story="))?.slice("--story=".length) ??
  "rooms") as keyof typeof STORIES;
if (!(storyName in STORIES)) {
  throw new Error(`--story is one of ${Object.keys(STORIES).join(", ")}: ${storyName}`);
}
const STORY = STORIES[storyName];
// Every story's module: cleanup removes what any of them left in the studio.
const storyModules: Record<string, any> = Object.fromEntries(
  await Promise.all(
    Object.entries(STORIES).map(async ([name, entry]) => [name, await import(entry.module)]),
  ),
);
const storyModule = storyModules[storyName];
const { createStory, OPUS, THREAD_TITLE } = storyModule;
const PROJECT_NAME: string = storyModule.PROJECT_NAME ?? "Orbit";
// A story on two computers: the second one, as the studio app knows it.
const pcLabel =
  args.find((arg) => arg.startsWith("--pc-label="))?.slice("--pc-label=".length) ?? "Windows PC";
const pcHome = args.find((arg) => arg.startsWith("--pc-home="))?.slice("--pc-home=".length) ?? null;
if (STORY.remote && pcHome === null) {
  throw new Error("--story=fleet needs --pc-home=<the second server's THREADLINES_HOME>.");
}
const PROMO_TITLES: string[] = Object.values(storyModules).map((module) => module.THREAD_TITLE);
// --viewport=864x1080 lays the app out at that size (the tall and square cuts);
// --hide-sidebar gives the thread the whole width.
const viewportArg = args.find((arg) => arg.startsWith("--viewport="))?.slice("--viewport=".length);
const viewport = viewportArg
  ? { width: Number(viewportArg.split("x")[0]), height: Number(viewportArg.split("x")[1]) }
  : { width: 1600, height: 934 };
if (![viewport.width, viewport.height].every((size) => Number.isInteger(size) && size >= 320)) {
  throw new Error(`--viewport takes WIDTHxHEIGHT in CSS pixels: ${viewportArg}`);
}
const hideSidebar = args.includes("--hide-sidebar");
if (!/^[A-Za-z0-9][\w.-]*$/.test(takeName) || takeName.includes("..")) {
  throw new Error(`Take names are letters, digits, dots and dashes: ${takeName}`);
}
const outDir = path.join("/tmp/rooms-promo/takes", takeName);

const { chromium } = await import(
  pathToFileURL(
    path.join(
      root,
      "node_modules/.pnpm/playwright-core@1.64.1/node_modules/playwright-core/index.mjs",
    ),
  ).href
);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser
  .contexts()
  .flatMap((context: any) => context.pages())
  .find((candidate: any) => candidate.url().startsWith(`${RENDERER}/`));
if (!page) throw new Error("The studio renderer is not open on 6066.");
const cdp = await page.context().newCDPSession(page);
page.on("console", (message: any) => {
  if (message.type() === "error") console.error("[renderer]", message.text().slice(0, 400));
});

// A story about what the app looks like in use (IN_FRONT) is recorded as the
// app behaves in front of other apps, wherever the studio's window is: live
// art runs at its own rate there, and at a calm 10 a second behind them. The
// renderer's one "is this window in front" check is served answering yes
// until the take ends; nothing on disk changes.
const IN_FRONT = /\/src\/lib\/pageAttention\.ts/;
/**
 * A failure before the take's own cleanup (set-up, a refused command) must not
 * leave the renderer answering "in front": take the answer away and reload.
 */
const leaveInFront = async (error: unknown) => {
  console.error(error);
  await page.unroute(IN_FRONT).catch(() => {});
  await page.reload().catch(() => {});
  console.error("The take failed before it started. Run `node take.ts --cleanup`.");
  process.exit(1);
};
if (!cleanupOnly && storyModule.IN_FRONT === true) {
  process.on("uncaughtException", leaveInFront);
  await page.route(IN_FRONT, async (route: any) => {
    const response = await route.fetch();
    const source: string = await response.text();
    const marker = "function isPageAttended() {";
    if (!source.includes(marker)) {
      throw new Error("pageAttention.ts changed shape: update IN_FRONT in take.ts.");
    }
    await route.fulfill({
      response,
      body: source.replace(
        marker,
        `${marker}\n  if (document.visibilityState === "visible") return true;`,
      ),
    });
  });
}

/** Deletes the promo threads on the studio server, then reloads to drop staged state. */
async function cleanup() {
  const removed = await page.evaluate(
    async ({ titles, studio }: { titles: string[]; studio: string }) => {
      const [{ useStore }, apiModule] = await Promise.all([
        import("/src/store.ts" as string),
        import("/src/environmentApi.ts" as string),
      ]);
      apiModule.__resetEnvironmentApiOverridesForTests();
      const state = useStore.getState();
      const env = state.activeEnvironmentId;
      const envState = state.environmentStateById[env];
      const api = apiModule.readEnvironmentApi(env);
      const promo = Object.values(envState.threadShellById).filter(
        (thread: any) =>
          titles.includes(thread.title) &&
          envState.projectById[thread.projectId]?.cwd.startsWith(studio),
      ) as any[];
      for (const thread of promo) {
        await api.orchestration.dispatchCommand({
          type: "thread.delete",
          commandId: crypto.randomUUID(),
          threadId: thread.id,
        });
      }
      return promo.length;
    },
    { titles: PROMO_TITLES, studio: STUDIO },
  );
  await page.reload();
  // waitForFunction would take an async predicate's promise as truthy.
  for (let tries = 0; ; tries += 1) {
    const ready = await page
      .evaluate(async () => {
        const { useStore } = await import("/src/store.ts" as string);
        const state = useStore.getState();
        return state.environmentStateById[state.activeEnvironmentId]?.bootstrapComplete === true;
      })
      .catch(() => false);
    if (ready) break;
    if (tries > 150) throw new Error("The studio app did not finish loading.");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  // Studio fixtures a story made for its take (child threads' worktrees).
  for (const module of Object.values(storyModules)) await module.cleanupStudio?.();
  return removed;
}

console.log(JSON.stringify({ cleanedUp: await cleanup() }));
if (cleanupOnly) {
  await browser.close();
  process.exit(0);
}

// Layout changes come before the thread exists, so a failure here leaves
// nothing to clean up; the finally below undoes them.
const toggleSidebar = page.getByRole("button", { name: /^(Hide|Show) sidebar$/ }).first();
if (viewportArg) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: SCALE,
    mobile: false,
  });
}
if (hideSidebar) await toggleSidebar.click();

// --- The renderer: theme, noise, the intercepting API. ---
const threadId = randomUUID();
const setup = await page.evaluate(
  async ({
    threadId,
    studio,
    isolated,
    projectName,
    pcLabel,
    wrapUp,
    keepTheme,
  }: {
    threadId: string;
    studio: string;
    isolated: boolean;
    projectName: string;
    pcLabel: string | null;
    wrapUp: boolean;
    keepTheme: boolean;
  }) => {
    const [{ useStore }, apiModule, runtime, settingsModule, catalog, links, branding] =
      await Promise.all([
        import("/src/store.ts" as string),
        import("/src/environmentApi.ts" as string),
        import("/src/environments/runtime/service.ts" as string),
        import("/src/hooks/useSettings.ts" as string),
        import("/src/environments/runtime/catalog.ts" as string),
        import("/src/environments/links/computerLinks.ts" as string),
        import("/src/branding.ts" as string),
      ]);
    // Checked before anything is changed: finished child threads wrap
    // themselves only with this client setting.
    if (
      isolated &&
      wrapUp &&
      settingsModule.getClientSettings().wrapUpChildThreadsOnFinish !== true
    ) {
      throw new Error(
        'Turn on "Wrap up finished child threads" in the studio (Settings › Threads) first.',
      );
    }
    if (!keepTheme) {
      localStorage.setItem("threadlines:theme", "dark");
      window.dispatchEvent(
        new StorageEvent("storage", { key: "threadlines:theme", newValue: "dark" }),
      );
    }
    document.getElementById("promo-style")?.remove();
    const style = document.createElement("style");
    style.id = "promo-style";
    // A capture-only toast (the stand-in gh is old) and the real usage meter.
    style.textContent = `[data-slot=toast-viewport]{display:none!important}
      li:has(> [data-testid=sidebar-usage-meter]){display:none!important}`;
    document.head.append(style);

    const state = useStore.getState();
    const env = state.activeEnvironmentId;
    const envState = state.environmentStateById[env];
    const orbit = Object.values(envState.projectById).find(
      (project: any) => project.name === projectName,
    ) as any;
    if (!orbit || !orbit.cwd.startsWith(studio))
      throw new Error(`Refusing: ${projectName} is not a studio project.`);

    // The studio's threads were seeded weeks ago; show them as recent work.
    // Only dates older than a day move (the seed refreshes some on launch).
    const dayAgo = Date.now() - 24 * 60 * 60_000;
    const isDate = (value: unknown): value is string =>
      typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value);
    const oldDates: number[] = [];
    const collect = (value: any) => {
      if (isDate(value) && Date.parse(value) < dayAgo) oldDates.push(Date.parse(value));
      else if (value && typeof value === "object") Object.values(value).forEach(collect);
    };
    collect(envState.sidebarThreadSummaryById);
    const delta = oldDates.length > 0 ? Date.now() - 9 * 60_000 - Math.max(...oldDates) : 0;
    const shiftDates = (value: any): any => {
      if (isDate(value))
        return Date.parse(value) < dayAgo
          ? new Date(Date.parse(value) + delta).toISOString()
          : value;
      if (Array.isArray(value)) return value.map(shiftDates);
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, shiftDates(entry)]),
        );
      return value;
    };
    if (delta > 0) {
      useStore.setState((current: any) => {
        const target = current.environmentStateById[env];
        return {
          environmentStateById: {
            ...current.environmentStateById,
            [env]: {
              ...target,
              threadShellById: shiftDates(target.threadShellById),
              sidebarThreadSummaryById: shiftDates(target.sidebarThreadSummaryById),
            },
          },
        };
      });
    }

    // The take's threads: the promo thread, and any a story registers later.
    const ids = new Set<string>([threadId]);
    const original = apiModule.readEnvironmentApi(env);
    const queue: any[] = [];
    apiModule.__setEnvironmentApiOverrideForTests(env, {
      ...original,
      orchestration: {
        ...original.orchestration,
        dispatchCommand: async (command: any) => {
          if (ids.has(command.threadId)) {
            queue.push(command);
            return { sequence: 0 };
          }
          return original.orchestration.dispatchCommand(command);
        },
      },
    });
    const promo: any = {
      ids,
      queue,
      shellResyncs: 0,
      apply: (events: any[]) => useStore.getState().applyOrchestrationEvents(events, env),
      forward: (command: any) => original.orchestration.dispatchCommand(command),
    };
    (window as any).__promo = promo;

    // The second computer: its thread's commands are caught the same way, and
    // its events go to its own state. Only the renderer's copy of how it
    // describes itself is dressed (a Windows PC's glyph, its own name as its
    // system name, this app's version), so nothing about it is faked on a server.
    let pc: any = null;
    if (pcLabel !== null) {
      const runtimeById = catalog.useSavedEnvironmentRuntimeStore.getState().byId;
      const pcEnv = Object.keys(runtimeById).find(
        (id) => runtimeById[id]?.descriptor?.label === pcLabel,
      );
      if (pcEnv === undefined) throw new Error(`The studio app has no computer called ${pcLabel}.`);
      const pcState = state.environmentStateById[pcEnv];
      const pcProject = Object.values(pcState?.projectById ?? {}).find(
        (project: any) => project.name === projectName,
      ) as any;
      if (!pcProject) throw new Error(`${pcLabel} has no ${projectName} project.`);
      const inbound = links.useComputerLinksStore
        .getState()
        .byEnvironmentId[pcEnv]?.snapshot.inbound.find((entry: any) => entry.environmentId === env);
      if (!inbound) throw new Error(`${pcLabel} isn't linked to this computer.`);
      if (inbound.access !== "allowed") {
        throw new Error(
          `Set ${pcLabel} to allow this computer's agents (Fleet › ${pcLabel}) first.`,
        );
      }
      const pcIds = new Set<string>();
      const pcQueue: any[] = [];
      const pcOriginal = apiModule.readEnvironmentApi(pcEnv);
      apiModule.__setEnvironmentApiOverrideForTests(pcEnv, {
        ...pcOriginal,
        orchestration: {
          ...pcOriginal.orchestration,
          dispatchCommand: async (command: any) => {
            if (pcIds.has(command.threadId)) {
              pcQueue.push(command);
              return { sequence: 0 };
            }
            return pcOriginal.orchestration.dispatchCommand(command);
          },
        },
      });
      const pcOrchestration = runtime.readEnvironmentConnection(pcEnv)?.client.orchestration;
      if (!pcOrchestration) throw new Error(`The studio app has no connection to ${pcLabel}.`);
      const pcSubscribe = pcOrchestration.subscribeThread;
      pcOrchestration.subscribeThread = (input: any, listener: any, options: any) =>
        pcIds.has(input.threadId)
          ? () => {}
          : pcSubscribe.call(pcOrchestration, input, listener, options);
      promo.pcIds = pcIds;
      promo.pcQueue = pcQueue;
      // The PC's events, then what its thread-list stream would add: a new
      // thread's shell there carries the thread that started it on this
      // computer (remoteOrigin), which the app's event path leaves out.
      promo.applyPc = (events: any[]) => {
        useStore.getState().applyOrchestrationEvents(events, pcEnv);
        for (const event of events) {
          const origin = event.type === "thread.created" ? event.payload.remoteOrigin : undefined;
          if (origin === undefined) continue;
          const threadId = event.payload.threadId;
          useStore.setState((current: any) => {
            const target = current.environmentStateById[pcEnv];
            return {
              environmentStateById: {
                ...current.environmentStateById,
                [pcEnv]: {
                  ...target,
                  threadShellById: {
                    ...target.threadShellById,
                    [threadId]: { ...target.threadShellById[threadId], remoteOrigin: origin },
                  },
                  sidebarThreadSummaryById: {
                    ...target.sidebarThreadSummaryById,
                    [threadId]: {
                      ...target.sidebarThreadSummaryById[threadId],
                      remoteOrigin: origin,
                    },
                  },
                  threadDetailLoadedById: { ...target.threadDetailLoadedById, [threadId]: true },
                },
              },
            };
          });
        }
      };
      // Kept dressed: a fresh config from the PC replaces its descriptor.
      const dress = (descriptor: any) =>
        descriptor && {
          ...descriptor,
          systemLabel: pcLabel,
          platform: { os: "windows", arch: "x64" },
          // Both servers run this checkout; only their build stamps differ.
          serverVersion: branding.APP_VERSION,
        };
      const dressed = (entry: any) =>
        entry?.descriptor?.platform?.os === "windows"
          ? entry
          : {
              ...entry,
              descriptor: dress(entry.descriptor),
              serverConfig: entry.serverConfig && {
                ...entry.serverConfig,
                environment: dress(entry.serverConfig.environment),
              },
            };
      const applyDress = () => {
        const store = catalog.useSavedEnvironmentRuntimeStore;
        const current = store.getState().byId[pcEnv];
        if (current && current.descriptor?.platform?.os !== "windows") {
          store.setState((value: any) => ({ byId: { ...value.byId, [pcEnv]: dressed(current) } }));
        }
        const linkState = links.useComputerLinksStore.getState().byEnvironmentId;
        for (const [holder, entry] of Object.entries(linkState) as Array<[string, any]>) {
          const snapshot = entry.snapshot;
          const outbound = snapshot.outbound.map((link: any) =>
            link.remoteEnvironmentId === pcEnv && link.remotePlatform !== "Windows"
              ? { ...link, remotePlatform: "Windows" }
              : link,
          );
          const inbound = snapshot.inbound.map((link: any) =>
            link.environmentId === pcEnv && link.platform !== "Windows"
              ? { ...link, platform: "Windows" }
              : link,
          );
          if (
            outbound.some((link: any, index: number) => link !== snapshot.outbound[index]) ||
            inbound.some((link: any, index: number) => link !== snapshot.inbound[index])
          ) {
            links.useComputerLinksStore.setState((value: any) => ({
              byEnvironmentId: {
                ...value.byEnvironmentId,
                [holder]: {
                  ...value.byEnvironmentId[holder],
                  snapshot: { ...snapshot, outbound, inbound },
                },
              },
            }));
          }
        }
      };
      applyDress();
      catalog.useSavedEnvironmentRuntimeStore.subscribe(applyDress);
      links.useComputerLinksStore.subscribe(applyDress);
      pc = {
        environmentId: pcEnv,
        label: pcLabel,
        macEnvironmentId: env,
        linkDeviceId: inbound.deviceId,
        // The name the PC knows this computer by, as its thread shows it.
        macLabel: inbound.label,
        projectId: pcProject.id,
        projectCwd: pcProject.cwd,
      };
    }

    if (isolated) {
      // The engine is the only server for the take's threads: a detail
      // subscription the app opens for one (opening it, prewarming its row)
      // gets nothing from the studio server, whose copy would replace the
      // story. Installed before the promo thread exists anywhere.
      const connection = runtime.readEnvironmentConnection(env);
      const orchestration = connection?.client.orchestration;
      if (!orchestration) throw new Error("The studio app has no server connection.");
      const subscribeThread = orchestration.subscribeThread;
      orchestration.subscribeThread = (input: any, listener: any, options: any) =>
        ids.has(input.threadId)
          ? () => {}
          : subscribeThread.call(orchestration, input, listener, options);
      if (orchestration.subscribeThread === subscribeThread) {
        throw new Error("Could not route the take's thread subscriptions to the engine.");
      }
      // A thread list reloaded from the server drops threads only the engine
      // knows, so a take where that happened is not used (see the end).
      const syncServerShellSnapshot = useStore.getState().syncServerShellSnapshot;
      useStore.setState({
        syncServerShellSnapshot: (...input: any[]) => {
          promo.shellResyncs += 1;
          return syncServerShellSnapshot(...input);
        },
      });
    }
    return { env, projectId: orbit.id, projectCwd: orbit.cwd, pc };
  },
  {
    threadId,
    studio: STUDIO,
    isolated: STORY.isolated,
    projectName: PROJECT_NAME,
    pcLabel: STORY.remote ? pcLabel : null,
    // Only a story with child threads needs them to wrap themselves up.
    wrapUp: storyModule.NEEDS_CHILD_WRAP_UP !== false,
    keepTheme,
  },
);

// --- The stand-in server for the thread. ---
const engine = createEngine(async (events) => {
  await page.evaluate((batch: any[]) => (window as any).__promo.apply(batch), events);
});
const now = () => new Date().toISOString();
await engine.run(
  {
    type: "project.create",
    commandId: `promo:${randomUUID()}`,
    projectId: setup.projectId,
    title: PROJECT_NAME,
    workspaceRoot: setup.projectCwd,
    createdAt: now(),
  },
  { push: false },
);
// The second computer's stand-in server, for its thread.
const pcEngine = createEngine(async (events) => {
  await page.evaluate((batch: any[]) => (window as any).__promo.applyPc(batch), events);
});
const pc = setup.pc && {
  ...setup.pc,
  worktreesDir: pcHome === null ? "" : path.join(pcHome, "worktrees"),
};
if (pc) {
  await pcEngine.run(
    {
      type: "project.create",
      commandId: `promo:${randomUUID()}`,
      projectId: pc.projectId,
      title: PROJECT_NAME,
      workspaceRoot: pc.projectCwd,
      createdAt: now(),
    },
    { push: false },
  );
}
const create = {
  type: "thread.create",
  commandId: `promo:${randomUUID()}`,
  threadId,
  projectId: setup.projectId,
  title: THREAD_TITLE,
  modelSelection: OPUS,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdAt: new Date(Date.now() - 8 * 60_000).toISOString(),
};
const created = await engine.run(create, { push: false });
await page.evaluate((command: any) => (window as any).__promo.forward(command), create);

// Commands the app sends for the thread, decided here in order.
const waiters = new Map<string, Array<(command: any) => void>>();
const handled: string[] = [];
const polling = new AbortController();
const poll = (async () => {
  while (!polling.signal.aborted) {
    const [commands, pcCommands] = await page.evaluate(() => {
      const promo = (window as any).__promo;
      return [promo.queue.splice(0), promo.pcQueue?.splice(0) ?? []];
    });
    for (const [owner, command] of [
      ...commands.map((command: any) => [engine, command] as const),
      ...pcCommands.map((command: any) => [pcEngine, command] as const),
    ]) {
      handled.push(command.type);
      if (process.env.PROMO_DEBUG) console.log("ui command", JSON.stringify(command).slice(0, 300));
      await owner.run(command);
      const pending = waiters.get(command.type);
      pending?.shift()?.(command);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
})();
const nextCommand = (type: string) =>
  new Promise<any>((resolve) => {
    waiters.set(type, [...(waiters.get(type) ?? []), resolve]);
  });

// --- Pointer, capture log. ---
const log = { marks: [] as any[], clicks: [] as any[] };
let started = performance.now();
const at = () => (performance.now() - started) / 1000;
let position = { x: 1100, y: 640 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function pointer() {
  await page.evaluate((start: { x: number; y: number }) => {
    document.getElementById("capture-pointer")?.remove();
    const element = document.createElement("div");
    element.id = "capture-pointer";
    element.style.cssText = `position:fixed;left:${start.x}px;top:${start.y}px;width:21px;height:28px;pointer-events:none;z-index:2147483647;contain:strict;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))`;
    element.innerHTML =
      '<svg width="21" height="28" viewBox="0 0 19 25"><path d="M2 1.5V20l4.5-4.4 3.6 8 3.3-1.5-3.6-7.8H16Z" fill="white" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    document.body.append(element);
    document.addEventListener(
      "pointermove",
      (event) => {
        element.style.left = `${event.clientX}px`;
        element.style.top = `${event.clientY}px`;
      },
      true,
    );
  }, position);
}

async function move(target: { x: number; y: number }, duration = 950) {
  const start = { ...position };
  const steps = Math.max(10, Math.round(duration / 16));
  for (let index = 1; index <= steps; index += 1) {
    const t = index / steps;
    const eased = t * t * (3 - 2 * t);
    const arc = Math.sin(Math.PI * t) * 10;
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x + (target.x - start.x) * eased,
      y: start.y + (target.y - start.y) * eased - arc,
    });
    await pause(duration / steps);
  }
  position = target;
}

async function rect(locator: any) {
  await locator.waitFor({ state: "visible", timeout: 15_000 });
  const box = await locator.boundingBox();
  if (!box) throw new Error("Target has no box.");
  return box;
}

async function click(
  locator: any,
  options: { duration?: number; hover?: number; hold?: number } = {},
) {
  const box = await rect(locator);
  const target = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await move(target, options.duration);
  await pause(options.hover ?? 200);
  log.clicks.push({ at: at(), x: target.x * SCALE, y: target.y * SCALE });
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      x: target.x,
      y: target.y,
      button: "left",
      clickCount: 1,
    });
    await pause(80);
  }
  await pause(options.hold ?? 350);
}

/**
 * The user's part is done: the pointer fades where it is, then the real
 * mouse moves onto the message box's empty space, so no hover state shows
 * and nothing covers what the agents write.
 */
async function rest() {
  await pause(300);
  await page.evaluate(() => {
    const element = document.getElementById("capture-pointer");
    if (element) {
      element.style.transition = "opacity 400ms ease";
      element.style.opacity = "0";
    }
  });
  await pause(450);
  const box = await rect(page.locator('[data-lexical-editor="true"]').last());
  await move({ x: box.x + box.width * 0.8, y: box.y + box.height * 0.5 }, 300);
}

// PROMO_SHOTS=<dir> saves a screenshot at every mark, to check a rehearsal by eye.
const shots: Array<Promise<unknown>> = [];
const HOLD_FILE = "/tmp/rooms-promo/hold";
const holdAt = process.env.PROMO_HOLD_AT ?? null;
// A hold another take left behind (it was stopped while holding) never stalls this one.
fs.rmSync(HOLD_FILE, { force: true });
function mark(name: string) {
  if (holdAt === name) {
    fs.mkdirSync(path.dirname(HOLD_FILE), { recursive: true });
    fs.writeFileSync(HOLD_FILE, `${name}\n`);
    console.log(`holding at ${name}: delete ${HOLD_FILE} to go on`);
  }
  log.marks.push({ name, at: at() });
  console.log(`mark ${name} @ ${at().toFixed(2)}s`);
  if (process.env.PROMO_SHOTS) {
    fs.mkdirSync(process.env.PROMO_SHOTS, { recursive: true });
    const file = `${String(log.marks.length).padStart(2, "0")}-${name}.png`;
    shots.push(
      page.screenshot({ path: path.join(process.env.PROMO_SHOTS, file) }).catch(() => undefined),
    );
  }
}

// --- Frames. ---
const frames: Array<{ file: string; at: number }> = [];
async function startFrames() {
  fs.mkdirSync(outDir, { recursive: true });
  cdp.on("Page.screencastFrame", async (event: any) => {
    const file = `frame-${String(frames.length).padStart(5, "0")}.jpg`;
    frames.push({ file, at: at() });
    fs.writeFileSync(path.join(outDir, file), Buffer.from(event.data, "base64"));
    await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 90,
    maxWidth: viewport.width * SCALE,
    maxHeight: viewport.height * SCALE,
    everyNthFrame: 1,
  });
  // The screencast sends a frame only for a paint after the last ack, so the
  // final paint before the page goes still can be lost (the footage then
  // freezes on an earlier state). One corner pixel repaints 10 times a second,
  // too faintly to see, so a later frame always follows. The reload in
  // cleanup() removes it.
  await page.evaluate(() => {
    const dot = document.createElement("div");
    dot.style.cssText =
      "position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;z-index:2147483646";
    document.body.append(dot);
    let on = false;
    setInterval(() => {
      if ((window as any).__promo?.steady) return;
      on = !on;
      dot.style.background = on ? "rgba(0,0,0,0.02)" : "rgba(0,0,0,0.01)";
    }, 100);
  });
}

// --- Where things are on screen, for the edit. ---
/**
 * Named elements the edit can frame or follow: a CSS selector (last match,
 * optionally widened to an ancestor) or a message id (its timeline row, its
 * text with `body`, or with `end` the box of its text's last line, where the
 * edit pins a label). The page samples them every 50 ms while the take records.
 */
type Target = {
  selector?: string;
  closest?: string;
  message?: string;
  body?: boolean;
  end?: boolean;
};
const TARGETS: Record<string, Target> = {
  thread: { selector: "[data-timeline-root]" },
  composer: { selector: '[data-lexical-editor="true"]', closest: "form" },
  trigger: { selector: '[data-chat-provider-model-picker="true"]' },
  picker: { selector: "[data-room-agents-section]", closest: '[data-slot="popover-popup"]' },
  working: { selector: "[data-turn-working-anchor]" },
  "side-status": { selector: "[data-side-answer-status]" },
};
async function track(name: string, target: Target) {
  TARGETS[name] = target;
  await page.evaluate(
    ({ name, target }: { name: string; target: Target }) => {
      (window as any).__promo.targets[name] = target;
    },
    { name, target },
  );
}
async function startTracking() {
  await page.evaluate(
    ({ targets, scale }: { targets: Record<string, Target>; scale: number }) => {
      const promo = (window as any).__promo;
      promo.targets = { ...targets };
      promo.samples = [];
      promo.trackStart = performance.now();
      const find = (target: Target): Element | null => {
        if (target.message !== undefined) {
          const id = CSS.escape(target.message);
          const body = document.querySelector(`[data-transcript-message-id="${id}"]`);
          // Agent request lines carry the message id on their row only.
          const row =
            body?.closest("[data-timeline-row-id]") ??
            document.querySelector(`[data-timeline-row-id="${id}"]`) ??
            document.querySelector(`[data-timeline-row-id$="${id}"]`);
          if (target.body) return body;
          if (target.end) return body ?? row;
          return row;
        }
        const all = document.querySelectorAll(target.selector ?? "");
        const last = all[all.length - 1] ?? null;
        return target.closest !== undefined ? (last?.closest(target.closest) ?? null) : last;
      };
      /** The box of the last line of visible text inside `element`. */
      const lastLine = (element: Element): DOMRect | null => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let last: DOMRect | null = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if ((node.textContent ?? "").trim().length === 0) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const boxes = [...range.getClientRects()].filter(
            (box) => box.width > 0 && box.height > 0,
          );
          if (boxes.length > 0) last = boxes[boxes.length - 1]!;
        }
        return last;
      };
      promo.trackTimer = setInterval(() => {
        const rects: Record<string, number[]> = {};
        for (const [name, target] of Object.entries(promo.targets as Record<string, Target>)) {
          const element = find(target);
          const box = element && target.end ? lastLine(element) : element?.getBoundingClientRect();
          if (box && box.width > 0 && box.height > 0) {
            rects[name] = [box.x, box.y, box.width, box.height].map((v) => Math.round(v * scale));
          }
        }
        promo.samples.push({ t: (performance.now() - promo.trackStart) / 1000, rects });
      }, 50);
    },
    { targets: TARGETS, scale: SCALE },
  );
}
/** The samples as per-element tracks, a point only where the rect changed. */
async function stopTracking(offset: number) {
  const samples: Array<{ t: number; rects: Record<string, number[]> }> = await page.evaluate(() => {
    const promo = (window as any).__promo;
    clearInterval(promo.trackTimer);
    return promo.samples;
  });
  const tracks: Record<string, Array<[number, ...number[]] | [number, null]>> = {};
  const last: Record<string, string> = {};
  for (const sample of samples) {
    const t = Math.round((sample.t + offset) * 1000) / 1000;
    for (const name of Object.keys(TARGETS)) {
      const rect = sample.rects[name];
      const key = rect ? rect.join(",") : "none";
      if (last[name] === key) continue;
      if (last[name] === undefined && !rect) continue;
      last[name] = key;
      (tracks[name] ??= []).push(rect ? [t, ...rect] : [t, null]);
    }
  }
  return tracks;
}

// --- The user's side of the story. ---
const composer = page.locator('[data-lexical-editor="true"]').last();
const story = createStory({
  engine,
  pcEngine,
  pc,
  threadId,
  ui: {
    async addSol() {
      const trigger = page.locator('[data-chat-provider-model-picker="true"]').last();
      await click(trigger, { duration: 1100, hover: 500, hold: 300 });
      mark("picker-open");
      await pause(1700);
      await click(page.locator('[data-room-add-agent="true"]'), { hover: 450, hold: 200 });
      mark("add-agent");
      await pause(1300);
      const codexTab = page.locator('[data-model-picker-tab="codex"]');
      if ((await codexTab.getAttribute("aria-selected")) !== "true") {
        await click(codexTab, { hover: 300, hold: 200 });
      }
      mark("codex");
      await pause(1200);
      const added = nextCommand("thread.participant.add");
      await click(
        page.locator("[data-model-picker-model-name]").filter({ hasText: /^GPT-6\.1-Sol$/ }),
        { hover: 900, hold: 200 },
      );
      const command = await added;
      await engine.run({
        type: "thread.participant.update",
        commandId: `promo:${randomUUID()}`,
        threadId,
        participantId: command.participant.id,
        modelOptions: storyModule.SOL_OPTIONS,
        createdAt: new Date().toISOString(),
      });
      mark("added");
      await rest();
      return command.participant.id;
    },
    async sendTo(agent, text, marks) {
      // Keyboard only: the pointer has faded, so nothing crosses the chat.
      await composer.focus();
      mark(`${marks}-mention`);
      await page.keyboard.type(`@${agent}`, { delay: 110 });
      await page.locator('[data-composer-item-id^="agent:"]').first().waitFor({ timeout: 5000 });
      await pause(800);
      await page.keyboard.press("Enter");
      mark(`${marks}-recipient`);
      await pause(1400);
      mark(`${marks}-typing`);
      await page.keyboard.type(text, { delay: 55 });
      await pause(700);
      const sent = nextCommand("thread.turn.start");
      await page.keyboard.press("Enter");
      const command = await sent;
      mark(`${marks}-sent`);
      return command.message.messageId;
    },
    async send(text: string) {
      // Keyboard only, like sendTo: the pointer fades where it is, so nothing
      // sits over the empty chat while you type.
      await page.evaluate(() => {
        const element = document.getElementById("capture-pointer");
        if (element) {
          element.style.transition = "opacity 300ms ease";
          element.style.opacity = "0";
        }
      });
      await page.locator('[data-lexical-editor="true"]').last().focus();
      mark("typing");
      await page.keyboard.type(text, { delay: 45 });
      await pause(600);
      const sent = nextCommand("thread.turn.start");
      await page.keyboard.press("Enter");
      const command = await sent;
      mark("sent");
      return { messageId: command.message.messageId };
    },
    async registerThread(id: string, on: "mac" | "pc" = "mac") {
      await page.evaluate(
        ({ id, on }: { id: string; on: string }) => {
          const promo = (window as any).__promo;
          (on === "pc" ? promo.pcIds : promo.ids).add(id);
        },
        { id, on },
      );
    },
    async openFleet() {
      await page.evaluate(() => {
        const element = document.getElementById("capture-pointer");
        if (element) element.style.opacity = "1";
      });
      // At phone width the left bar's places are a row at the top of the sheet.
      await openSidebar();
      await click(page.locator('[data-testid="rail-fleet"]:visible'), { hover: 400, hold: 300 });
      await until("Fleet to open", () => page.evaluate(() => location.hash.includes("fleet")));
      // Nothing to type into here: the pointer fades by the rail.
      await pause(300);
      await page.evaluate(() => {
        const element = document.getElementById("capture-pointer");
        if (element) {
          element.style.transition = "opacity 400ms ease";
          element.style.opacity = "0";
        }
      });
      await pause(450);
    },
    async unfoldReport() {
      await page.evaluate(() => {
        const element = document.getElementById("capture-pointer");
        if (element) element.style.opacity = "1";
      });
      await click(page.locator("[data-agent-message-fold]").last(), { hover: 500, hold: 300 });
      await rest();
    },
    async openFromFleet(id: string) {
      await page.evaluate(() => {
        const element = document.getElementById("capture-pointer");
        if (element) element.style.opacity = "1";
      });
      await click(page.locator(`[data-testid="fleet-thread-${id}"]`), { hover: 500, hold: 250 });
      await until("the thread to open", () =>
        page.evaluate((id: string) => location.hash.endsWith(id), id),
      );
      await rest();
    },
    async clickStart() {
      const responded = nextCommand("thread.child-request.respond");
      await click(
        page
          .locator('[data-testid="child-threads-panel"] button')
          .filter({ hasText: /^Start(?: all)?$/ }),
        { duration: 1100, hover: 700, hold: 250 },
      );
      await responded;
      await rest();
    },
    async openFamily(parentId: string) {
      await openSidebar();
      await click(page.locator(`[data-testid="thread-family-${parentId}"]`), {
        hover: 500,
        hold: 300,
      });
    },
    async openThread(id: string, kind: "child" | "parent") {
      await openSidebar();
      // The title, not the row's middle: hovering a row shows its wrap-up
      // button there, and a click on that files the thread under Wrapped.
      const title = kind === "child" ? `child-title-${id}` : `thread-title-${id}`;
      await click(page.locator(`[data-testid="${title}"]`), { hover: 500, hold: 250 });
      await until("the thread to open", () =>
        page.evaluate((id: string) => location.hash.endsWith(id), id),
      );
      await rest();
    },
    evaluate: (fn: any, arg?: unknown) => page.evaluate(fn, arg),
    async clickOn(selector: string, options: { hover?: number; hold?: number } = {}) {
      await showPointer();
      await click(page.locator(selector).last(), options);
    },
    async hoverOn(selector: string) {
      await showPointer();
      const box = await rect(page.locator(selector).last());
      await move({ x: box.x + box.width / 2, y: box.y + box.height / 2 }, 700);
    },
    async dragAlong(thumb: string, track: string, to: number) {
      await showPointer();
      const knob = await rect(page.locator(thumb).last());
      const rail = await rect(page.locator(track).last());
      const from = { x: knob.x + knob.width / 2, y: knob.y + knob.height / 2 };
      await move(from, 800);
      await pause(350);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...from,
        button: "left",
        clickCount: 1,
      });
      await pause(250);
      const target = { x: rail.x + rail.width * to, y: from.y };
      const steps = 70;
      for (let index = 1; index <= steps; index += 1) {
        const t = index / steps;
        const eased = t * t * (3 - 2 * t);
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: from.x + (target.x - from.x) * eased,
          y: from.y,
          button: "left",
          buttons: 1,
        });
        await pause(32);
      }
      await pause(300);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...target,
        button: "left",
        clickCount: 1,
      });
      position = target;
    },
    async drawOn(selector: string, points: ReadonlyArray<readonly [number, number]>) {
      await showPointer();
      const box = await rect(page.locator(selector).last());
      const path = points.map(([x, y]) => ({
        x: box.x + box.width * x,
        y: box.y + box.height * y,
      }));
      await move(path[0]!, 600);
      const press = { button: "left", clickCount: 1 } as const;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...path[0]!, ...press });
      for (const point of path) {
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          ...point,
          button: "left",
          buttons: 1,
        });
        await pause(24);
      }
      position = path.at(-1)!;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...position, ...press });
      await pause(250);
    },
    type: (text: string, delay = 55) => page.keyboard.type(text, { delay }),
    press: (key: string) => page.keyboard.press(key),
    // While the art is the only thing moving, the corner pixel rests, so every
    // captured frame is one of the art's (encode-take.py evens out their timing).
    steady: (on: boolean) =>
      page.evaluate((value: boolean) => {
        (window as any).__promo.steady = value;
      }, on),
    blur: () =>
      page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      }),
    focusComposer: () => page.locator('[data-lexical-editor="true"]').last().focus(),
    rest,
    until,
    narrow: viewport.width < 768,
    mark,
    track(name: string, messageId: string, part?: "row" | "body" | "end") {
      void track(name, { message: messageId, body: part === "body", end: part === "end" });
    },
    trackSelector(name: string, selector: string, closest?: string) {
      void track(name, closest === undefined ? { selector } : { selector, closest });
    },
    async sleep(ms: number) {
      await pause(ms);
      while (holdAt !== null && fs.existsSync(HOLD_FILE)) await pause(200);
    },
  },
});

/** Shows the pointer again after rest() or send() faded it. */
async function showPointer() {
  await page.evaluate(() => {
    const element = document.getElementById("capture-pointer");
    if (element) {
      element.style.transition = "opacity 200ms ease";
      element.style.opacity = "1";
    }
  });
}

/**
 * At phone width the sidebar is a sheet: open it before reaching a row in it.
 * The pointer shows again for the trip (rest() faded it).
 */
async function openSidebar() {
  await page.evaluate(() => {
    const element = document.getElementById("capture-pointer");
    if (element) element.style.opacity = "1";
  });
  const sheetOpen = await page
    .locator('[data-mobile="true"][data-sidebar="sidebar"]')
    .isVisible()
    .catch(() => false);
  const narrow = viewport.width < 768;
  if (narrow && !sheetOpen) {
    // At this width the header's own button opens the sheet.
    await click(page.locator('[data-slot="sidebar-trigger"]').first(), { hover: 300, hold: 600 });
  }
}

async function until(label: string, predicate: () => Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await pause(100);
  }
}

let seconds = 0;
let trackOffset = 0;
let shellResyncs = 0;
let tracks: Awaited<ReturnType<typeof stopTracking>> = {};
try {
  // Studio fixtures the story needs before its threads appear (worktrees).
  // Inside the guarded part, so a failure here is cleaned up below.
  await storyModule.prepareStudio?.(threadId, pc ?? undefined);
  await until("the studio server to create the thread", () =>
    page.evaluate(async (threadId: string) => {
      const { useStore } = await import("/src/store.ts" as string);
      const state = useStore.getState();
      return Boolean(
        state.environmentStateById[state.activeEnvironmentId].threadShellById[threadId],
      );
    }, threadId),
  );
  await page.evaluate(
    ({ env, threadId }: { env: string; threadId: string }) => {
      location.hash = `#/${env}/${threadId}`;
    },
    { env: setup.env, threadId },
  );
  await until("the thread to open", () =>
    page.evaluate((threadId: string) => location.hash.endsWith(threadId), threadId),
  );
  if (STORY.isolated) {
    // No detail snapshot comes from the server for an isolated story's
    // threads, so the app learns the promo thread from the engine as well.
    await page.evaluate((batch: any[]) => (window as any).__promo.apply(batch), created);
    // What a detail snapshot would also say: the thread's history is in, so
    // an empty thread reads as empty, not as still loading.
    await page.evaluate(
      async ({ env, threadId }: { env: string; threadId: string }) => {
        const { useStore } = await import("/src/store.ts" as string);
        useStore.setState((current: any) => {
          const target = current.environmentStateById[env];
          return {
            environmentStateById: {
              ...current.environmentStateById,
              [env]: {
                ...target,
                threadDetailLoadedById: { ...target.threadDetailLoadedById, [threadId]: true },
              },
            },
          };
        });
      },
      { env: setup.env, threadId },
    );
  }
  await pause(1500);
  const prologue = await story.prologue();
  await pause(1200);
  await page.mouse.move(position.x, position.y);
  await pointer();
  started = performance.now();
  await startTracking();
  trackOffset = at();
  if (!rehearse) await startFrames();
  await pause(400);
  await story.take(prologue);
} finally {
  fs.rmSync(HOLD_FILE, { force: true });
  seconds = at();
  await Promise.all(shots);
  if (process.env.PROMO_SHOTS) {
    await page
      .screenshot({ path: path.join(process.env.PROMO_SHOTS, "zz-last.png") })
      .catch(() => undefined);
  }
  tracks = await stopTracking(trackOffset).catch(() => ({}));
  shellResyncs = await page
    .evaluate(() => (window as any).__promo?.shellResyncs ?? 0)
    .catch(() => 0);
  if (!rehearse) await cdp.send("Page.stopScreencast").catch(() => {});
  // What the story changed in the studio outside its thread (its theme).
  await story.restore?.().catch((error: unknown) => console.error("Restore failed.", error));
  if (hideSidebar) await toggleSidebar.click().catch(() => {});
  if (viewportArg) await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  polling.abort();
  await poll.catch(() => {});
  // The reload in cleanup() below brings the app's own focus check back.
  await page.unroute(IN_FRONT).catch(() => {});
  process.off("uncaughtException", leaveInFront);
  // The thread's story exists only in this renderer: the server's copy has no
  // agents and no session, so a message sent in it would start a real turn.
  // Delete it and reload, which also drops the intercepting API.
  await cleanup().catch((error) => console.error("Cleanup failed; run --cleanup.", error));
}

if (!rehearse) {
  fs.writeFileSync(
    path.join(outDir, "frames.txt"),
    frames
      .map(
        (frame, index) =>
          `file '${frame.file}'\nduration ${Math.max(0.001, (frames[index + 1]?.at ?? seconds) - frame.at).toFixed(4)}\n`,
      )
      .join("") + `file '${frames.at(-1)?.file}'\n`,
  );
  fs.writeFileSync(
    path.join(outDir, "take.json"),
    JSON.stringify(
      {
        story: storyName,
        seconds,
        scale: SCALE,
        viewport,
        firstFrameAt: frames[0]?.at ?? 0,
        // Spans where only live art moved, as [from mark, to mark] (encode-take.py).
        steady: storyModule.STEADY_MARKS ?? [],
        shellResyncs,
        ...log,
        tracks,
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify({ take: takeName, frames: frames.length, handled, threadId }));
if (shellResyncs > 0) {
  console.error(
    `The app reloaded its thread list from the server ${shellResyncs} time(s) during the take, which drops the story's child threads. Don't use this take; record it again.`,
  );
  process.exitCode = 1;
}
await browser.close();

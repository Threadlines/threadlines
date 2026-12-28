// Short clips for "What's new" in the app (`feature.clip` in the changelog, see
// docs/release.md): one feature each, about 8 seconds, no cuts and no labels.
//
//   node take.ts drawing --story=clips --clip=drawing --viewport=880x495 --hide-sidebar
//
// Each clip starts on a finished exchange and shows the one thing the feature
// adds. The agents' side is the commands the server would produce, as in the
// other stories; the user's side goes through the app's own controls.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { createEngine } from "./engine.ts";

type Json = Record<string, any>;
type Engine = ReturnType<typeof createEngine>;

export interface ClipsUi {
  clickOn(selector: string, options?: { hover?: number; hold?: number }): Promise<void>;
  /** Presses at the first point and draws through the rest, as parts of the element's box. */
  drawOn(selector: string, points: ReadonlyArray<readonly [number, number]>): Promise<void>;
  type(text: string, delay?: number): Promise<void>;
  evaluate<T>(fn: (arg: any) => T | Promise<T>, arg?: unknown): Promise<T>;
  rest(): Promise<void>;
  hoverOn(selector: string): Promise<void>;
  until(label: string, predicate: () => Promise<boolean>): Promise<void>;
  mark(name: string): void;
  sleep(ms: number): Promise<void>;
}

const CLIPS = ["drawing", "checks", "apps", "storage", "ci", "sidebar"] as const;
type Clip = (typeof CLIPS)[number];
const clipArg = process.argv.find((arg) => arg.startsWith("--clip="))?.slice("--clip=".length);
const chosenClip = () => {
  const clip = CLIPS.find((known) => known === clipArg);
  if (clip === undefined) throw new Error(`--clip is one of ${CLIPS.join(", ")}: ${clipArg}`);
  return clip;
};

export const OPUS = { instanceId: "claudeAgent", model: "claude-opus-5-6" };
export const THREAD_TITLE = "Orbit overview page";
export const NEEDS_CHILD_WRAP_UP = false;
export const IN_FRONT = true;

const ORBIT = "/Users/Shared/Threadlines Marketing Studio/Orbit";
/** A picture of the Orbit page, in a folder its repository ignores. */
const PICTURE = path.join(ORBIT, "dist/overview.png");

const id = (prefix: string) => `${prefix}:${randomUUID()}`;

export async function prepareStudio() {
  if (chosenClip() !== "drawing") return;
  const picture = process.env.CLIP_PICTURE;
  if (!picture) throw new Error("Set CLIP_PICTURE to a picture of the Orbit page.");
  fs.mkdirSync(path.dirname(PICTURE), { recursive: true });
  fs.copyFileSync(picture, PICTURE);
}
export async function cleanupStudio() {
  fs.rmSync(PICTURE, { force: true });
}

export function createStory(input: { engine: Engine; threadId: string; ui: ClipsUi }) {
  const { engine, threadId, ui } = input;
  let clockOffsetMs = 0;
  const iso = () => new Date(Date.now() + clockOffsetMs).toISOString();
  const command = (type: string, fields: Json) =>
    engine.run({ type, commandId: id("promo"), threadId, createdAt: iso(), ...fields });

  const session = (status: string, turnId: string | null) =>
    command("thread.session.set", {
      session: {
        threadId,
        status,
        providerName: "claudeAgent",
        providerInstanceId: "claudeAgent",
        providerSessionId: "promo-claudeAgent",
        providerThreadId: "promo-claudeAgent-thread",
        runtimeMode: "full-access",
        activeTurnId: turnId,
        participantId: null,
        pendingBackgroundTaskCount: 0,
        lastError: null,
        updatedAt: iso(),
      },
    });

  /** A message from the user (or, with a trigger, from the server) and the turn it starts. */
  const ask = async (text: string, fields: Json = {}, messageId = id("message")) => {
    await command("thread.turn.start", {
      message: { messageId, role: "user", text, attachments: [] },
      modelSelection: OPUS,
      runtimeMode: "full-access",
      interactionMode: "default",
      ...fields,
    });
    const turnId = id("turn");
    await session("running", turnId);
    return turnId;
  };

  const step = async (turnId: string, payload: Json, ms: number) => {
    const toolCallId = id("toolu");
    for (const [kind, status] of [
      ["tool.started", "inProgress"],
      ["tool.completed", "completed"],
    ]) {
      await command("thread.activity.append", {
        activity: {
          id: id("activity"),
          tone: "tool",
          kind,
          summary: payload.title,
          payload: { ...payload, toolCallId, status },
          turnId,
          createdAt: iso(),
        },
      });
      if (kind === "tool.started") await ui.sleep(ms);
    }
  };
  const edit = (turnId: string, file: string, oldString: string, newString: string, ms: number) =>
    step(
      turnId,
      {
        itemType: "file_change",
        title: "File change",
        detail: file,
        data: {
          toolName: "Edit",
          input: { file_path: `${ORBIT}/${file}`, old_string: oldString, new_string: newString },
        },
      },
      ms,
    );
  const mcp = (turnId: string, tool: string, ms: number) =>
    step(
      turnId,
      {
        itemType: "mcp_tool_call",
        title: "MCP tool call",
        detail: tool,
        data: { toolName: `mcp__threadlines_computer__${tool}`, input: {} },
      },
      ms,
    );

  let checkpoints = 0;
  /** The agent's last words, then the end of its turn. `cps` 0 writes them at once. */
  const finish = async (turnId: string, text: string, files: ReadonlyArray<Json>, cps = 90) => {
    const messageId = id("assistant");
    const size = cps === 0 ? text.length : 3;
    for (let at = 0; at < text.length; at += size) {
      await command("thread.message.assistant.delta", {
        messageId,
        turnId,
        delta: text.slice(at, at + size),
      });
      if (cps > 0) await ui.sleep((size / cps) * 1000);
    }
    checkpoints += 1;
    await engine.batch(async () => {
      await command("thread.message.assistant.complete", {
        messageId,
        turnId,
        completesTurn: true,
      });
      await command("thread.turn.diff.complete", {
        turnId,
        completedAt: iso(),
        checkpointRef: `refs/threadlines/promo/${checkpoints}`,
        status: "ready",
        files,
        assistantMessageId: messageId,
        checkpointTurnCount: checkpoints,
        completesTurn: true,
      });
      await session("ready", null);
    });
  };

  // --- Draw on a picture ---
  const drawing = {
    async prologue() {
      clockOffsetMs = -60_000;
      const turnId = await ask("Show me the overview page.");
      await finish(turnId, `Here it is.\n\n![Overview page](<${PICTURE}>)`, [], 0);
      clockOffsetMs = 0;
      await ui.sleep(1500);
    },
    async take() {
      ui.mark("open");
      await ui.clickOn('[data-testid="chat-image-figure"] img, img[alt="Overview page"]', {
        hover: 250,
        hold: 500,
      });
      ui.mark("viewer");
      await ui.clickOn('[aria-label="Draw on this picture"]', { hover: 250, hold: 500 });
      // Around the badge that sits right after the menu.
      const loop = Array.from({ length: 41 }, (_, index) => {
        const angle = -Math.PI / 2 + (index / 40) * Math.PI * 2.15;
        return [0.362 + Math.cos(angle) * 0.036, 0.05 + Math.sin(angle) * 0.042] as const;
      });
      await ui.drawOn('[aria-label="Drawing area"]', loop);
      ui.mark("drawn");
      await ui.clickOn('[aria-label="Note for the agent"]', { hover: 100, hold: 150 });
      await ui.type("Move this to the right", 45);
      await ui.sleep(300);
      await ui.clickOn('button:has-text("Attach to chat")', { hover: 200, hold: 300 });
      ui.mark("attached");
      await ui.sleep(1600);
    },
  };

  // --- Checks after edits ---
  const CHECKS = [
    { id: "typecheck", name: "Typecheck", command: "npm run typecheck" },
    { id: "test", name: "Test", command: "npm test" },
  ];
  const runChecks = async (
    turnId: string,
    rootTurnId: string,
    attempt: number,
    results: ReadonlyArray<{ passed: boolean; ms: number; output?: string }>,
  ) => {
    const runId = randomUUID();
    const startedAt = iso();
    const checks: Json[] = CHECKS.map((check) => ({
      scriptId: check.id,
      scriptName: check.name,
      command: check.command,
      status: "waiting",
    }));
    const record = () =>
      command("thread.verification.start", {
        run: {
          runId,
          turnId,
          rootTurnId,
          scriptId: CHECKS[0]!.id,
          scriptName: CHECKS.map(({ name }) => name).join(", "),
          command: CHECKS.map((check) => check.command).join(" && "),
          trigger: "auto",
          status: "running",
          attempt,
          maxRetries: 2,
          startedAt,
          cwd: ORBIT,
          checks: checks.map((check) => ({ ...check })),
        },
      });
    for (const [index, result] of results.entries()) {
      Object.assign(checks[index]!, { status: "running", startedAt: iso() });
      await record();
      await ui.sleep(result.ms);
      Object.assign(checks[index]!, {
        status: result.passed ? "passed" : "failed",
        durationMs: result.ms,
        exitCode: result.passed ? 0 : 1,
        timedOut: false,
        outputTail: result.output ?? null,
      });
    }
    const failed = results.some(({ passed }) => !passed);
    const retryMessageId = randomUUID();
    await command("thread.verification.finish", {
      runId,
      status: failed ? "failed" : "passed",
      finishedAt: iso(),
      durationMs: results.reduce((total, { ms }) => total + ms, 0),
      exitCode: failed ? 1 : 0,
      timedOut: false,
      outputTail: results.find(({ output }) => output)?.output ?? null,
      willRetry: failed,
      ...(failed ? { retryMessageId } : {}),
      checks,
    });
    return retryMessageId;
  };
  const checks = {
    async prologue() {
      clockOffsetMs = -30_000;
      const turnId = await ask("Show usage as a percentage.");
      clockOffsetMs = 0;
      await ui.sleep(600);
      return turnId;
    },
    async take(turnId: string) {
      ui.mark("open");
      await edit(
        turnId,
        "src/lib/usage.ts",
        "  return window.used;",
        "  return (window.used / window.limit) * 100;",
        500,
      );
      await finish(turnId, "Usage now shows as a percentage.", [
        { path: "src/lib/usage.ts", kind: "modified", additions: 1, deletions: 1 },
      ]);
      ui.mark("checking");
      const output =
        "FAIL tests/usage.test.ts\nAssertionError: expected 120 to be 100\n  usagePercentage stops at 100";
      const retryMessageId = await runChecks(turnId, turnId, 0, [
        { passed: true, ms: 900 },
        { passed: false, ms: 1100, output },
      ]);
      ui.mark("failed");
      await ui.sleep(900);
      const fix = await ask(
        `A check failed after your edits. Fix the cause.\n\nTest (npm test):\n${output}`,
        { trigger: "verificationRetry" },
        retryMessageId,
      );
      await ui.sleep(300);
      await edit(
        fix,
        "src/lib/usage.ts",
        "  return (window.used / window.limit) * 100;",
        "  return Math.min(100, (window.used / window.limit) * 100);",
        600,
      );
      await finish(fix, "Usage went over 100%. It stops at 100 now.", [
        { path: "src/lib/usage.ts", kind: "modified", additions: 1, deletions: 1 },
      ]);
      await runChecks(fix, turnId, 1, [
        { passed: true, ms: 800 },
        { passed: true, ms: 900 },
      ]);
      ui.mark("passed");
      await ui.sleep(1800);
    },
  };

  // --- Use your apps and Chrome ---
  const requestId = randomUUID();
  const TABS = [
    ["Orbit: overview", "https://orbit.example"],
    ["Release checklist", "https://docs.orbit.example"],
    ["Orbit status", "https://status.orbit.example"],
  ].map(([title, origin], index) => ({
    browserId: "chrome",
    browserLabel: "Google Chrome",
    targetId: `clip-tab-${index}`,
    title,
    origin,
    sanitizedUrl: `${origin}/`,
  }));
  /** What the computer says about app control, as its state stream would. */
  const setControl = (control: { asking: boolean; action: string | null }) =>
    ui.evaluate((state: Json) => (window as any).__promo.setComputerState(state), {
      desktopBridgeAvailable: true,
      enableComputerUse: true,
      enableChromeControl: true,
      accessibility: "granted",
      screenRecording: "granted",
      chromeBrowsers: [],
      pendingApprovals: control.asking
        ? [
            {
              kind: "chrome_tab",
              requestId,
              threadId,
              participantId: null,
              agentLabel: "Claude",
              phase: "selecting",
              tabs: TABS,
              reason: "Check that the Activity link opens.",
              createdAt: iso(),
            },
          ]
        : [],
      activeGrants:
        control.action === null
          ? []
          : [
              {
                grantId: requestId,
                kind: "chrome_tab",
                threadId,
                participantId: null,
                agentLabel: "Claude",
                targetLabel: TABS[0]!.title,
                chromeBrowserLabel: "Google Chrome",
                chromeTargetId: TABS[0]!.targetId,
                approvedOrigin: TABS[0]!.origin,
                status: "active",
                lastAction: control.action,
                expiresAtMs: Date.now() + 3_600_000,
              },
            ],
      trustedClient: true,
      localDesktopClient: true,
    });
  const apps = {
    async prologue() {
      // The thread's app control answers from here, never from this Mac: no
      // real window or tab is listed, and nothing on it is controlled.
      await ui.evaluate(async () => {
        const [{ useStore }, apiModule] = await Promise.all([
          import("/src/store.ts" as string),
          import("/src/environmentApi.ts" as string),
        ]);
        const env = useStore.getState().activeEnvironmentId;
        const api = apiModule.readEnvironmentApi(env);
        const listeners = new Set<(state: any) => void>();
        const promo = (window as any).__promo;
        promo.computerState = null;
        promo.setComputerState = (state: any) => {
          promo.computerState = state;
          for (const listener of listeners) listener(state);
        };
        apiModule.__setEnvironmentApiOverrideForTests(env, {
          ...api,
          computer: {
            ...api.computer,
            subscribeState: (listener: (state: any) => void) => {
              listeners.add(listener);
              if (promo.computerState) listener(promo.computerState);
              return () => listeners.delete(listener);
            },
            getState: async () => promo.computerState,
            respondApproval: async (answer: any) => {
              promo.computerAnswer = answer;
              return { requestId: answer.requestId, decision: answer.decision };
            },
          },
        });
        // The thread already follows the real state: leave it and come back.
        const thread = location.hash;
        location.hash = "#/fleet";
        await new Promise((resolve) => setTimeout(resolve, 1000));
        location.hash = thread;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (listeners.size === 0) throw new Error("The thread still follows this Mac's own apps.");
      });
      clockOffsetMs = -20_000;
      const turnId = await ask("Check that the Activity link works, in my Chrome.");
      clockOffsetMs = 0;
      await setControl({ asking: true, action: null });
      await ui.sleep(1200);
      return turnId;
    },
    async take(turnId: string) {
      ui.mark("open");
      await ui.sleep(500);
      await ui.clickOn('[data-testid="computer-tab-option"][data-target-id="clip-tab-0"]', {
        hover: 250,
        hold: 500,
      });
      await ui.clickOn('button:has-text("Share for this thread")', { hover: 250, hold: 150 });
      ui.mark("shared");
      await setControl({ asking: false, action: "Reading the page" });
      void ui.rest();
      await mcp(turnId, "chrome_connect", 600);
      await mcp(turnId, "chrome_snapshot", 700);
      await setControl({ asking: false, action: "Clicked Activity" });
      await mcp(turnId, "chrome_click", 900);
      await mcp(turnId, "chrome_screenshot", 700);
      await finish(turnId, "It works. Activity opens and lists today's events.", []);
      ui.mark("done");
      await ui.sleep(1800);
    },
  };

  // --- See what fills your disk ---
  const GB = 1e9;
  const DRIVE = { id: "/", name: "Macintosh HD", totalBytes: 994.7 * GB, main: true };
  const XCODE = 11.8 * GB;
  const BUILD = 96.4 * GB;
  const CACHES = 18.6 * GB;
  /** The page's data as the server sends it, before or after the clear. */
  const storageSnapshot = (freed: number, job: Json | null) => {
    // A row the server is done with says so itself.
    const cleared = (itemId: string) => {
      const item = job?.items.find((entry: Json) => entry.itemId === itemId);
      return item?.status === "done" ? { cleared: { freedBytes: item.freedBytes } } : {};
    };
    return {
      space: {
        drives: [{ ...DRIVE, freeBytes: 52.3 * GB + freed }],
        readAt: iso(),
      },
      report: {
        scanId: "clip-scan",
        scannedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        drive: { ...DRIVE, freeBytes: 52.3 * GB + freed },
        categories: [
          {
            id: "worktrees",
            title: "Worktrees",
            bytes: 241.6 * GB - Math.min(freed, BUILD),
            lines: [{ id: "used", title: "14 used in the last 7 days", bytes: 145.2 * GB }],
          },
          {
            id: "virtual",
            title: "Docker, emulators and virtual machines",
            bytes: 118.4 * GB - Math.max(0, freed - BUILD - CACHES),
            lines: [{ id: "docker", title: "Docker", bytes: 106.6 * GB }],
          },
          {
            id: "caches",
            title: "Package caches",
            bytes: 74.9 * GB - Math.min(Math.max(0, freed - BUILD), CACHES),
            lines: [{ id: "pnpm", title: "pnpm store", bytes: 44.5 * GB }],
          },
          {
            id: "agents",
            title: "Agents and Threadlines",
            bytes: 16.2 * GB,
            lines: [{ id: "agents", title: "Agent chat history", bytes: 16.2 * GB }],
          },
          {
            id: "other",
            title: "Apps and your files",
            bytes: 491.3 * GB,
            lines: [{ id: "rest", title: "Not measured", bytes: 491.3 * GB }],
          },
        ],
        items: [
          {
            id: "build",
            group: "safe",
            title: "Packages and build files in 9 idle worktrees",
            detail:
              "From worktrees nobody used for 7 days. The next setup or build makes them again.",
            bytes: BUILD,
            parts: [],
            ...cleared("build"),
          },
          {
            id: "caches",
            group: "safe",
            title: "Download caches",
            detail: "Each tool downloads these again when it needs them.",
            bytes: CACHES,
            parts: [],
            ...cleared("caches"),
          },
          {
            id: "xcode",
            group: "safe",
            title: "Xcode device files",
            detail: "Xcode copies them again the next time you connect a device.",
            bytes: XCODE,
            parts: [],
            ...cleared("xcode"),
          },
        ],
      },
      scan: null,
      scanError: null,
      job,
      driveOffer: null,
    };
  };
  const pushStorage = (snapshot: Json) =>
    ui.evaluate((value: Json) => (window as any).__promo.pushStorage(value), snapshot);
  const storage = {
    async prologue() {
      // The page's storage calls answer from here: this Mac's own disk is never
      // read, listed or cleared.
      await ui.evaluate(
        async (first: Json) => {
          const [{ useStore }, storageModule] = await Promise.all([
            import("/src/store.ts" as string),
            import("/src/components/fleet/storage/useComputerStorage.ts" as string),
          ]);
          const env = useStore.getState().activeEnvironmentId;
          const listeners = new Set<(snapshot: any) => void>();
          const promo = (window as any).__promo;
          promo.storage = first;
          promo.pushStorage = (snapshot: any) => {
            promo.storage = snapshot;
            for (const listener of listeners) listener(snapshot);
          };
          storageModule.__setStorageClientForTests(env, {
            subscribe: (_input: any, listener: (snapshot: any) => void) => {
              listeners.add(listener);
              listener(promo.storage);
              return () => listeners.delete(listener);
            },
            readSpace: async () => promo.storage.space,
            run: async (input: any) => {
              promo.storageRun = input;
              return {
                requestId: input.requestId,
                startedAt: new Date().toISOString(),
                finishedAt: null,
                items: promo.storage.report.items.map((item: any) => ({
                  itemId: item.id,
                  title: item.title,
                  status: "waiting",
                  freedBytes: null,
                })),
              };
            },
            scan: async () => {},
            cancelScan: async () => {},
            useDrive: async () => {},
            movePictures: async () => {},
          });
          location.hash = `#/fleet/${env}/storage`;
        },
        storageSnapshot(0, null),
      );
      await ui.until("the storage page", () =>
        ui.evaluate(() => document.querySelector('[data-testid="storage-clear"]') !== null),
      );
      await ui.sleep(800);
    },
    async take() {
      ui.mark("open");
      await ui.sleep(1100);
      await ui.clickOn('[data-testid="storage-clear"]', { hover: 250, hold: 700 });
      ui.mark("asked");
      await ui.clickOn('[data-testid="storage-confirm"] button:text-is("Clear")', {
        hover: 450,
        hold: 150,
      });
      ui.mark("clearing");
      // Off the bar and the rows: hovering one dims the others.
      void ui.hoverOn('[data-testid="storage-scan-line"]');
      const requestId = await ui.evaluate(() => (window as any).__promo.storageRun.requestId);
      const startedAt = iso();
      const sizes: ReadonlyArray<readonly [string, string, number, number]> = [
        ["build", "Packages and build files in 9 idle worktrees", BUILD, 1100],
        ["caches", "Download caches", CACHES, 600],
        ["xcode", "Xcode device files", XCODE, 500],
      ];
      let freed = 0;
      for (const [index, [, , bytes, ms]] of sizes.entries()) {
        const job = (current: "running" | "done", finished: boolean) => ({
          requestId,
          startedAt,
          finishedAt: finished ? iso() : null,
          items: sizes.map(([itemId, title, size], at) => ({
            itemId,
            title,
            status: at < index ? "done" : at === index ? current : "waiting",
            freedBytes: at < index || (at === index && current === "done") ? size : null,
          })),
        });
        await pushStorage(storageSnapshot(freed, job("running", false)));
        await ui.sleep(ms);
        freed += bytes;
        await pushStorage(storageSnapshot(freed, job("done", index === sizes.length - 1)));
      }
      ui.mark("cleared");
      await ui.sleep(2200);
    },
    // The app keeps each computer's last report in this browser.
    restore: () =>
      ui.evaluate(async () => {
        const { useStore } = await import("/src/store.ts" as string);
        localStorage.removeItem(`fleet-storage:${useStore.getState().activeEnvironmentId}`);
      }),
  };

  // --- Follow your CI runs ---
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
  const REPOSITORY = "threadlines-labs/orbit-demo";
  const ACCESS = { canWrite: true, canAdminister: true, defaultBranch: "main" };
  const ciRun = (
    runId: string,
    title: string,
    status: string,
    start: number,
    end: number,
    more: Json,
  ) => ({
    id: runId,
    attempt: 1,
    number: Number(runId),
    title,
    workflowId: "10",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    kind: "main",
    status,
    branch: "main",
    commitSha: runId.padEnd(40, "a1b2c3d4"),
    actor: { login: "maya-orbit", avatarUrl: null },
    pullRequestNumber: null,
    createdAt: ago(start),
    startedAt: ago(start),
    updatedAt: ago(end),
    url: `https://github.com/${REPOSITORY}/actions/runs/${runId}`,
    ...more,
  });
  const ci = {
    async prologue() {
      const onMain = { kind: "main", event: "push" };
      const deploy = {
        ...onMain,
        workflowId: "11",
        workflowName: "Deploy",
        workflowPath: ".github/workflows/deploy.yml",
      };
      const failed = ciRun("482", "Show usage as a percentage", "failure", 260, 95, {
        ...onMain,
        failure: { job: "Test", step: "Run npm test" },
      });
      // Earlier runs, for the bars beside each workflow.
      const earlier = [190, 204, 187, 231, 196, 209, 184, 222, 198, 205, 191, 214, 188, 201];
      const runs = [
        ciRun("483", "Move the update badge to the right", "running", 70, 1, {
          kind: "pull-request",
          event: "pull_request",
          branch: "fix/update-badge",
          pullRequestNumber: 129,
          progress: { done: 2, total: 4, step: "Run npm test", failed: 0, running: 1 },
        }),
        failed,
        ...earlier.flatMap((seconds, index) => {
          const start = 1500 + index * 4300;
          return [
            ciRun(
              String(470 - index * 2),
              "Retry failed checkouts",
              "success",
              start,
              start - seconds,
              onMain,
            ),
            ciRun(
              String(471 - index * 2),
              "Retry failed checkouts",
              "success",
              start - 5,
              start - 5 - Math.round(seconds * 1.3),
              { ...deploy, commitSha: String(470 - index * 2).padEnd(40, "a1b2c3d4") },
            ),
          ];
        }),
      ];
      const step = (
        number: number,
        name: string,
        start: number,
        end: number,
        status = "success",
      ) => ({
        number,
        name,
        status,
        startedAt: ago(start),
        completedAt: ago(end),
      });
      const job = (jobId: string, name: string, status: string, steps: Json[]) => ({
        id: jobId,
        name,
        status,
        startedAt: steps[0]!.startedAt,
        completedAt: steps.at(-1)!.completedAt,
        url: `https://github.com/${REPOSITORY}/actions/runs/482/job/${jobId}`,
        steps,
      });
      await ui.evaluate(
        async (data: Json) => {
          const [{ useStore }, apiModule, alerts] = await Promise.all([
            import("/src/store.ts" as string),
            import("/src/environmentApi.ts" as string),
            import("/src/lib/ciAlertsStore.ts" as string),
          ]);
          const state = useStore.getState();
          const env = state.activeEnvironmentId;
          const orbit = Object.values(state.environmentStateById[env].projectById).find(
            (project: any) => project.name === "Orbit",
          ) as any;
          const api = apiModule.readEnvironmentApi(env);
          const readAt = () => new Date().toISOString();
          apiModule.__setEnvironmentApiOverrideForTests(env, {
            ...api,
            ci: {
              ...api.ci,
              repositories: async () => ({
                repositories: [
                  {
                    projectId: orbit.id,
                    projectTitle: "Orbit",
                    provider: "github",
                    host: "github.com",
                    repository: data.repository,
                  },
                ],
              }),
              runs: async () => ({
                access: data.access,
                runs: data.runs,
                hasMore: false,
                readAt: readAt(),
              }),
              run: async () => ({
                access: data.access,
                run: data.failed,
                jobs: data.jobs,
                readAt: readAt(),
              }),
              jobLog: async () => ({ lines: data.log, omitted: 0 }),
              workflows: async () => ({ access: data.access, workflows: [] }),
            },
          });
          alerts.useCiAlertsStore.setState({ failures: [], repositories: [] });
          location.hash = "#/ci";
        },
        {
          repository: REPOSITORY,
          access: ACCESS,
          runs,
          failed,
          jobs: [
            job("901", "Test", "failure", [
              step(1, "Set up job", 255, 251),
              step(2, "Install packages", 251, 214),
              step(3, "Run npm test", 214, 98, "failure"),
            ]),
            job("902", "Typecheck", "success", [step(1, "Run npm run typecheck", 254, 201)]),
            job("903", "Lint", "success", [step(1, "Run npm run lint", 254, 219)]),
          ],
          log: [
            { text: "> orbit@2.4.0 test" },
            { text: "> node --test" },
            { text: "" },
            { text: "✔ starts at zero (1.2 ms)" },
            { text: "✖ stops at 100 percent (2.6 ms)", level: "error" },
            { text: "  AssertionError: expected 120 to be 100", level: "error" },
            { text: "    at tests/usage.test.ts:14:3" },
          ],
        },
      );
      await ui.until("the runs", () =>
        ui.evaluate(() => document.body.innerText.includes("CI on main")),
      );
      await ui.sleep(1200);
    },
    async take() {
      ui.mark("open");
      await ui.sleep(700);
      await ui.clickOn('[data-testid="ci-workflow-row"][aria-label^="CI on main"]', {
        hover: 300,
        hold: 1700,
      });
      ui.mark("log");
      await ui.clickOn('button:has-text("Fix with an agent")', { hover: 450, hold: 200 });
      await ui.until("the draft", () => ui.evaluate(() => location.hash.includes("draft")));
      ui.mark("draft");
      void ui.rest();
      await ui.sleep(2300);
    },
  };

  // --- A sidebar sorted by whose turn it is ---
  const sidebarLayout = (yourTurn: boolean) =>
    ui.evaluate(async (on: boolean) => {
      const settings = await import("/src/hooks/useSettings.ts" as string);
      settings.updateSettings({ enableYourTurnSidebar: on });
    }, yourTurn);
  const approvalId = randomUUID();
  const approval = (turnId: string, kind: string, payload: Json) =>
    command("thread.activity.append", {
      activity: {
        id: id("activity"),
        tone: kind === "approval.requested" ? "approval" : "info",
        kind,
        summary: kind === "approval.requested" ? "Command approval requested" : "Approval resolved",
        payload: { requestId: approvalId, requestKind: "command", ...payload },
        turnId,
        createdAt: iso(),
      },
    });
  const sidebar = {
    async prologue() {
      await sidebarLayout(true);
      clockOffsetMs = -45_000;
      const turnId = await ask("Move the update badge to the right of the menu.");
      clockOffsetMs = 0;
      const messageId = id("assistant");
      await command("thread.message.assistant.delta", {
        messageId,
        turnId,
        delta: "I'll move the badge, then put up a preview for you.",
      });
      await command("thread.message.assistant.complete", { messageId, turnId });
      await edit(turnId, "src/styles.css", "  margin-left: 8px;", "  margin-left: auto;", 200);
      // Someone reading another thread while this one works. The list holds a
      // few of the studio's own threads, as recent work, and no unsent drafts.
      await ui.evaluate(async (promoId: string) => {
        const [{ useStore }, drafts] = await Promise.all([
          import("/src/store.ts" as string),
          import("/src/composerDraftStore.ts" as string),
        ]);
        const draftStore = drafts.useComposerDraftStore;
        for (const key of Object.keys(draftStore.getState().draftThreadsByThreadKey)) {
          draftStore.getState().clearDraftThread(key);
        }
        const minutesAgo: Record<string, number> = {
          "Checkout recovery": 6,
          "Usage insights": 24,
          "Rollout cohorts": 51,
          "Project file editing": 95,
        };
        const env = useStore.getState().activeEnvironmentId;
        const shells = Object.values(
          useStore.getState().environmentStateById[env].threadShellById,
        ) as any[];
        const now = Date.now();
        (window as any).__promo.apply(
          shells
            .filter(({ id, title }) => id !== promoId && minutesAgo[title] === undefined)
            .map(({ id }) => ({
              type: "thread.deleted",
              payload: { threadId: id, deletedAt: new Date(now).toISOString() },
            })),
        );
        const recent = (thread: any) => {
          const minutes = minutesAgo[thread.title];
          if (thread.id === promoId || minutes === undefined) return thread;
          const at = new Date(now - minutes * 60_000).toISOString();
          return {
            ...thread,
            updatedAt: at,
            latestUserMessageAt: at,
            doneOverride: { state: "active", at },
            lastSeenAt: new Date(now).toISOString(),
          };
        };
        const all = (threads: any) =>
          Object.fromEntries(Object.entries(threads).map(([id, thread]) => [id, recent(thread)]));
        useStore.setState((current: any) => {
          const target = current.environmentStateById[env];
          return {
            environmentStateById: {
              ...current.environmentStateById,
              [env]: {
                ...target,
                threadShellById: all(target.threadShellById),
                sidebarThreadSummaryById: all(target.sidebarThreadSummaryById),
              },
            },
          };
        });
        const other = shells.find(({ title }) => title === "Usage insights");
        if (!other) throw new Error("The studio has no thread called Usage insights.");
        location.hash = `#/${env}/${other.id}`;
        // The studio seeded this exchange months ago, on a model that has
        // since been replaced. Make it match the time its row shows.
        const messagesOf = () =>
          useStore.getState().environmentStateById[env].messagesByThreadId[other.id];
        for (let tries = 0; !messagesOf()?.length; tries += 1) {
          if (tries === 50) throw new Error("Usage insights did not load.");
          await new Promise((done) => setTimeout(done, 100));
        }
        const model = { instanceId: "codex", model: "gpt-6.3-astra" };
        const ago = (seconds: number) =>
          new Date(now - minutesAgo["Usage insights"]! * 60_000 - seconds * 1000).toISOString();
        useStore.setState((current: any) => {
          const target = current.environmentStateById[env];
          const messages = target.messagesByThreadId[other.id].map((message: any) =>
            message.role === "user"
              ? { ...message, createdAt: ago(60), completedAt: ago(60) }
              : {
                  ...message,
                  createdAt: ago(30),
                  completedAt: ago(0),
                  agentModels: { primary: { modelSelection: model, nameIndex: 1 } },
                },
          );
          return {
            environmentStateById: {
              ...current.environmentStateById,
              [env]: {
                ...target,
                messagesByThreadId: { ...target.messagesByThreadId, [other.id]: messages },
              },
            },
          };
        });
      }, threadId);
      await ui.sleep(1800);
      return turnId;
    },
    async take(turnId: string) {
      ui.mark("open");
      await ui.sleep(1300);
      await approval(turnId, "approval.requested", {
        detail: "npm run deploy:preview",
        title: "Claude wants to run a command",
        availableDecisions: ["accept", "decline", "cancel"],
      });
      ui.mark("asks");
      await ui.sleep(1200);
      await ui.clickOn(`[data-testid="thread-title-${threadId}"]`, { hover: 250, hold: 900 });
      ui.mark("opened");
      await ui.clickOn('button:has-text("Approve once")', { hover: 350, hold: 150 });
      await approval(turnId, "approval.resolved", { decision: "accept" });
      ui.mark("allowed");
      void ui.rest();
      await step(
        turnId,
        {
          itemType: "command_execution",
          title: "Command run",
          detail: "npm run deploy:preview",
          data: { toolName: "Bash", input: { command: "npm run deploy:preview" } },
        },
        2400,
      );
    },
    restore: () => sidebarLayout(false),
  };

  const clips: Record<
    Clip,
    {
      prologue(): Promise<any>;
      take(prologue: any): Promise<void>;
      /** What the clip changed in the studio beyond its thread. */
      restore?(): Promise<unknown>;
    }
  > = {
    drawing,
    checks,
    apps,
    storage,
    ci,
    sidebar,
  };
  const clip = clips[chosenClip()];
  return {
    async prologue() {
      // The ring by Send shows this Mac's real plan usage. The reload after the take removes this.
      await ui.evaluate(() => {
        const style = document.createElement("style");
        style.textContent = '[aria-label^="Context window"] { visibility: hidden; }';
        document.head.append(style);
      });
      return clip.prologue();
    },
    take: (prologue: any) => clip.take(prologue),
    restore: async () => {
      await clip.restore?.();
    },
  };
}

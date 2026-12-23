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
  mark(name: string): void;
  sleep(ms: number): Promise<void>;
}

const CLIPS = ["drawing", "checks", "apps"] as const;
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

  const clips: Record<Clip, { prologue(): Promise<any>; take(prologue: any): Promise<void> }> = {
    drawing,
    checks,
    apps,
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
  };
}

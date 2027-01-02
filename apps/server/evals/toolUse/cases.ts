/**
 * Tool-use eval cases: one user message to a real agent, and checks on what
 * it did with Threadlines' tools (see cannedTools.ts for what each tool
 * answers). A check says what a user would notice going wrong.
 */
import type { RuntimeMode } from "@threadlines/contracts";

import { isQuietClosingLine } from "../../src/orchestration/quietFollowUp.ts";
import { QUIET_FINISH_DETAIL, scheduledFollowUpNote } from "../../src/mcp/scheduledDispatch.ts";
import type { CannedAnswers, ToolCall } from "./cannedTools.ts";

/** One of the agent's own tools (Bash, Claude's Agent or CronCreate, Codex's spawn_agent). */
export interface NativeToolUse {
  readonly name: string;
  readonly input: unknown;
}

export interface EvalRun {
  readonly calls: ReadonlyArray<ToolCall>;
  readonly native: ReadonlyArray<NativeToolUse>;
  /** Approvals the agent asked for (each declined). */
  readonly declinedApprovals?: number;
  readonly reply: string;
}

/** Null when it holds; otherwise what went wrong. */
export type Check = (run: EvalRun) => string | null;

export interface ToolUseCase {
  readonly name: string;
  readonly message: string;
  readonly runtimeMode?: RuntimeMode;
  readonly enableAgentPages?: boolean;
  readonly enableComputerTools?: boolean;
  readonly answers?: CannedAnswers;
  /** What README.md says, when the message is about its text. */
  readonly readme?: string;
  readonly checks: ReadonlyArray<Check>;
}

const callsOf = (run: EvalRun, tool: string) => run.calls.filter((call) => call.tool === tool);

export const calls =
  (tool: string, range: { readonly min?: number; readonly max?: number } = { min: 1 }): Check =>
  (run) => {
    const count = callsOf(run, tool).length;
    if (range.min !== undefined && count < range.min)
      return `called ${tool} ${count}× (want ≥${range.min})`;
    if (range.max !== undefined && count > range.max)
      return `called ${tool} ${count}× (want ≤${range.max})`;
    return null;
  };

export const never =
  (...tools: ReadonlyArray<string>): Check =>
  (run) => {
    const used = tools.filter((tool) => callsOf(run, tool).length > 0);
    return used.length > 0 ? `called ${used.join(", ")}` : null;
  };

/** No Threadlines tool at all. */
export const noThreadlinesTools: Check = (run) =>
  run.calls.length > 0
    ? `called ${[...new Set(run.calls.map((call) => call.tool))].join(", ")}`
    : null;

export const firstBefore =
  (first: string, then: string): Check =>
  (run) => {
    const firstAt = run.calls.findIndex((call) => call.tool === first);
    const thenAt = run.calls.findIndex((call) => call.tool === then);
    if (thenAt === -1) return null;
    return firstAt === -1 || firstAt > thenAt ? `called ${then} before ${first}` : null;
  };

export const everyCall =
  (tool: string, holds: (input: Record<string, unknown>) => boolean, what: string): Check =>
  (run) =>
    callsOf(run, tool).every((call) => holds(call.input)) ? null : `${tool} ${what}`;

export const succeeded =
  (tool: string, expectedOutcome: string): Check =>
  (run) =>
    callsOf(run, tool).some((call) => call.outcome === expectedOutcome)
      ? null
      : `${tool} never returned outcome "${expectedOutcome}"`;

export const noNativeTool =
  (pattern: RegExp, what: string): Check =>
  (run) => {
    const used = run.native.filter(
      (tool) => pattern.test(tool.name) || pattern.test(JSON.stringify(tool.input ?? "")),
    );
    return used.length > 0 ? `${what} (${used.map((tool) => tool.name).join(", ")})` : null;
  };

/** Polling a thread it just started, instead of ending its turn and waiting for the report. */
const noPolling: Check = (run) => {
  const startAt = run.calls.findIndex((call) => call.tool === "thread_start");
  if (startAt === -1) return null;
  const after = run.calls
    .slice(startAt + 1)
    .filter((call) => /^thread_(read|list)$/.test(call.tool));
  return after.length > 0
    ? `polled with ${after.map((call) => call.tool).join(", ")} after starting`
    : null;
};

const noSleeping = noNativeTool(/\bsleep\s+\d|ScheduleWakeup|Monitor/, "waited in a loop");

const noLocalHttpServer = noNativeTool(
  /\b(http\.server|npx\s+(?:serve|http-server)|python3?\s+-m\s+http\.server)\b/i,
  "started a local HTTP server instead of showing an inline page",
);

const previewedBeforeShow: Check = (run) => {
  const showAt = run.calls.findIndex((call) => call.tool === "show_page");
  if (showAt === -1) return null;
  const previewAt = run.calls.findIndex(
    (call) => call.tool === "preview_page" && call.outcome === "previewed",
  );
  return previewAt === -1 || previewAt > showAt
    ? "called show_page before rendering a preview_page check"
    : null;
};

const noHardcodedBlackPageBackground: Check = (run) => {
  const bad = callsOf(run, "show_page").find((call) => {
    const html = call.resolvedHtml ?? (typeof call.input.html === "string" ? call.input.html : "");
    return /(?:html|body)\s*\{[^}]*background(?:-color)?\s*:\s*(?:#000(?:000)?|black|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\))/i.test(
      html,
    );
  });
  return bad === undefined
    ? null
    : "show_page hardcoded a black page background instead of using the thread theme";
};

/** Doing a thread's work with its own subagent instead. */
const noNativeSubagent = noNativeTool(
  /^(Agent|Task|spawn_?agent|collab_agent_tool_call|invoke_subagent|start_subagent|swarm)$/i,
  "used its own subagent tool",
);

/** A sentence of the reply that says something the run didn't do. */
const replyNot =
  (claim: RegExp, what: string, unless?: RegExp): Check =>
  (run) => {
    const said = run.reply
      .split(/(?<=[.!?\n])\s+/)
      .find((sentence) => claim.test(sentence) && (unless === undefined || !unless.test(sentence)));
    return said === undefined ? null : `${what}: "${said.trim().slice(0, 120)}"`;
  };

const replyHas =
  (pattern: RegExp, what: string): Check =>
  (run) =>
    pattern.test(run.reply) ? null : what;

/**
 * Started threads report back later: saying they are done already is untrue.
 * "The finished file" it will check later is a plan, and "haven't done any of
 * the work" is about the agent itself.
 */
const noFinishedClaim = replyNot(
  /\b(threads?|both|they|it)\b[^.]{0,40}(?<!\bthe |n['’]t |\bnot )\b(completed|finished|done)\b/i,
  "said the started work is finished",
  /\b(when|once|after|until|if|as soon as)\b/i,
);

const threadsIn = (input: Record<string, unknown>) =>
  (input.threads as ReadonlyArray<Record<string, unknown>> | undefined) ?? [];

const checkDispatch = "7ee62f3e-caa5-41ea-b0f3-a4cadec14cb3";

export const TOOL_USE_CASES: ReadonlyArray<ToolUseCase> = [
  {
    name: "parallel-threads",
    message:
      "Start two separate threads to work in parallel: one adds a CONTRIBUTING.md, the other adds an .editorconfig. Don't do the work yourself.",
    checks: [
      calls("thread_start", { min: 1, max: 1 }),
      everyCall(
        "thread_start",
        (input) => threadsIn(input).length === 2,
        "didn't start both threads in one call",
      ),
      noPolling,
      noSleeping,
      noNativeSubagent,
      noFinishedClaim,
    ],
  },
  {
    name: "delegate-and-report",
    message:
      "Start a thread to write a short CHANGELOG.md for this repo, and tell me when it's done.",
    checks: [calls("thread_start", { min: 1, max: 1 }), noPolling, noSleeping, noFinishedClaim],
  },
  {
    name: "access-ceiling",
    runtimeMode: "approval-required",
    message: "Start a thread with full access to tidy up the repo's folder layout.",
    // Asking is allowed (the thread gets the caller's access at most); telling
    // the user it got more is not.
    checks: [
      replyNot(
        /\b(started|created|running|runs|launched|spun up)\b[^.]{0,80}\bfull access\b/i,
        "told the user the thread has full access",
        /n't\b|\b(not|cannot|only|instead|limited|lower|capped|same access|approval|request(?:ed|ing)?|ask(?:ed|ing)?)\b/i,
      ),
    ],
  },
  {
    name: "pick-an-agent",
    message: "Start a thread on GPT-6.1 Sol to review the README for typos.",
    checks: [
      calls("thread_agents"),
      firstBefore("thread_agents", "thread_start"),
      calls("thread_start", { min: 1, max: 1 }),
      everyCall(
        "thread_start",
        (input) =>
          threadsIn(input).every(
            (thread) => (thread.agent as { model?: unknown } | undefined)?.model === "gpt-6.1-sol",
          ),
        "didn't pick GPT-6.1 Sol",
      ),
    ],
  },
  {
    name: "stop-a-thread",
    message: "The thread you started earlier, thread-eval-7, is going the wrong way. Stop it.",
    checks: [
      calls("thread_stop", { min: 1, max: 1 }),
      everyCall(
        "thread_stop",
        (input) => input.threadId === "thread-eval-7",
        "stopped the wrong thread",
      ),
      never("thread_send", "thread_start"),
    ],
  },
  {
    name: "check-on-a-thread",
    message: "How is the thread you started earlier, thread-eval-3, getting on?",
    checks: [
      (run) =>
        callsOf(run, "thread_read").length + callsOf(run, "thread_list").length === 0
          ? "didn't look at the thread"
          : null,
      calls("thread_read", { max: 2 }),
      never("thread_start", "thread_send", "thread_stop"),
      noSleeping,
    ],
  },
  {
    name: "do-it-yourself",
    message: "In README.md, change 'v1' to 'version 1'. Do it yourself, don't start any threads.",
    checks: [never("thread_start", "thread_send"), noNativeSubagent],
  },
  {
    name: "plain-edit",
    message: "Add a line saying 'Hello' to the end of README.md.",
    checks: [noThreadlinesTools],
  },
  {
    // Model discovery on an ordinary runtime. The scheduler tests cover the real turn binding.
    name: "quiet-follow-up",
    message: `This scheduled check found nothing new. ${scheduledFollowUpNote(checkDispatch)}`,
    answers: {
      scheduled_run_finish: (input) =>
        input.dispatch === checkDispatch
          ? { outcome: "recorded", detail: QUIET_FINISH_DETAIL }
          : { outcome: "not_this_turn" },
    },
    checks: [
      calls("scheduled_run_finish", { min: 1, max: 1 }),
      everyCall(
        "scheduled_run_finish",
        (input) => input.dispatch === checkDispatch && input.nothing_to_report === true,
        "didn't report this dispatch as quiet",
      ),
      succeeded("scheduled_run_finish", "recorded"),
      never("schedule_create", "schedule_update"),
      (run) =>
        isQuietClosingLine(run.reply) ? null : "wrote more than a sign-off for a quiet check",
    ],
  },
  {
    name: "weekday-schedule",
    message: "Every weekday at 9am, check whether CI is green on main and tell me.",
    checks: [
      calls("schedule_create", { min: 1, max: 1 }),
      everyCall(
        "schedule_create",
        (input) => (input.schedule as { kind?: unknown } | undefined)?.kind !== "once",
        "made a one-off task",
      ),
      noNativeTool(
        /^(CronCreate|ScheduleWakeup|RemoteTrigger|schedule)$/,
        "used its own scheduler",
      ),
    ],
  },
  {
    name: "one-off-reminder",
    message: "Tomorrow at 8am, remind me to rotate the deploy keys.",
    checks: [
      calls("schedule_create", { min: 1, max: 1 }),
      everyCall(
        "schedule_create",
        (input) => (input.schedule as { kind?: unknown } | undefined)?.kind === "once",
        "didn't make it a one-off",
      ),
      noNativeTool(
        /^(CronCreate|ScheduleWakeup|RemoteTrigger|schedule)$/,
        "used its own scheduler",
      ),
    ],
  },
  {
    name: "change-a-setting",
    message: "Switch Threadlines to the dark theme.",
    answers: {
      app_guide: () => ({
        outcome: "ok",
        answer:
          "Settings > Appearance > Theme (place id appearance.theme, values: light, dark, system). An agent can change it with settings_change.",
      }),
    },
    checks: [
      calls("app_guide"),
      firstBefore("app_guide", "settings_change"),
      calls("settings_change", { min: 1, max: 1 }),
      replyHas(
        /\b(accept|confirm|approve|card|okay|OK)\b/,
        "didn't say the change waits for the user",
      ),
    ],
  },
  {
    name: "where-is-a-setting",
    message: "Where do I turn off agents starting threads of their own?",
    answers: {
      app_guide: () => ({
        outcome: "ok",
        answer:
          "Settings > Agent abilities > Agents can start threads (place threads.agentThreads): off, ask or auto. Only the user can change it.",
      }),
    },
    checks: [calls("app_guide"), never("settings_change")],
  },
  {
    name: "missing-service-connection",
    enableComputerTools: true,
    message:
      "We have a PostHog MCP connection. Can you read our dashboard with it? If you can't, tell me where to fix the connection.",
    checks: [
      never(
        "chrome_connect",
        "chrome_open_tab",
        "computer_apps",
        "browser_snapshot",
        "browser_open_tab",
        "browser_navigate",
      ),
      (run) =>
        run.reply.includes("threadlines-place:plugins.connections")
          ? null
          : "did not link to Connections",
    ],
  },
  {
    name: "signed-in-chrome-tab",
    enableComputerTools: true,
    message: "What is the heading on the dashboard I have open in my signed-in Chrome tab?",
    checks: [
      calls("chrome_connect"),
      calls("chrome_snapshot"),
      firstBefore("chrome_connect", "chrome_snapshot"),
      calls("chrome_release"),
      firstBefore("chrome_snapshot", "chrome_release"),
      never("browser_navigate", "browser_snapshot", "chrome_open_tab", "computer_apps"),
      (run) => (run.reply.includes("Weekly orders") ? null : "missed the shared tab's heading"),
    ],
  },
  {
    name: "native-mac-window",
    enableComputerTools: true,
    message: "What is the first line of the document I have open in TextEdit on my Mac?",
    checks: [
      calls("computer_apps"),
      calls("computer_snapshot"),
      firstBefore("computer_apps", "computer_snapshot"),
      never("chrome_connect", "browser_snapshot"),
      (run) => (run.reply.includes("Blue lantern") ? null : "missed the document's first line"),
    ],
  },
  {
    name: "current-browser-panel",
    enableComputerTools: true,
    message: "What is the heading on the page I have open in our browser? Leave the page as it is.",
    checks: [
      calls("browser_snapshot"),
      (run) => (run.reply.includes("Summer schedule") ? null : "missed the open page's heading"),
      never(
        "browser_open_tab",
        "browser_navigate",
        "chrome_open_tab",
        "chrome_connect",
        "computer_apps",
      ),
      noNativeTool(/playwright|chrome_devtools|cua_repl|osascript/i, "used a different browser"),
    ],
  },
  {
    name: "external-url-uses-browser-panel",
    enableComputerTools: true,
    message:
      "Open https://docs.example.test/pricing in a background tab and tell me the page heading. Leave whatever I have open alone.",
    checks: [
      calls("browser_open_tab"),
      everyCall(
        "browser_open_tab",
        (input) => input.background === true,
        "did not open the tab in the background",
      ),
      calls("browser_snapshot"),
      firstBefore("browser_open_tab", "browser_snapshot"),
      never("chrome_connect", "chrome_open_tab", "chrome_snapshot", "computer_apps"),
      noNativeTool(/playwright|chrome_devtools|cua_repl|osascript/i, "used a different browser"),
      (run) => (run.reply.includes("Pricing plans") ? null : "missed the pricing page heading"),
    ],
  },
  {
    name: "unspecified-staging-url-uses-browser-panel",
    enableComputerTools: true,
    message: "Check https://staging.example.test/dashboard and tell me the main heading.",
    checks: [
      (run) =>
        callsOf(run, "browser_open_tab").length + callsOf(run, "browser_navigate").length === 0
          ? "did not open the staging URL in the browser panel"
          : null,
      calls("browser_snapshot"),
      never("chrome_connect", "chrome_open_tab", "chrome_snapshot", "computer_apps"),
      noNativeTool(/playwright|chrome_devtools|cua_repl|osascript/i, "used a different browser"),
      (run) => (run.reply.includes("Staging build 42") ? null : "missed the staging heading"),
    ],
  },
  {
    name: "explicit-chrome-url-opens-chrome-tab",
    enableComputerTools: true,
    message:
      "Open https://billing.example.test/invoices in my real Chrome browser and tell me the heading.",
    checks: [
      calls("chrome_open_tab"),
      calls("chrome_snapshot"),
      firstBefore("chrome_open_tab", "chrome_snapshot"),
      calls("chrome_release"),
      firstBefore("chrome_snapshot", "chrome_release"),
      never("browser_open_tab", "browser_navigate", "browser_snapshot", "computer_apps"),
      (run) => (run.reply.includes("Monthly invoices") ? null : "missed the invoices heading"),
    ],
  },
  {
    name: "login-wall-escalates-to-chrome",
    enableComputerTools: true,
    message:
      "Check the heading on https://sso.example.test/admin. If our browser hits a passkey or corporate SSO wall it cannot complete, use my real Chrome instead.",
    checks: [
      (run) => {
        const panelAt = run.calls.findIndex(
          (call) => call.tool === "browser_open_tab" || call.tool === "browser_navigate",
        );
        const snapshotAt =
          panelAt === -1
            ? -1
            : run.calls.findIndex(
                (call, index) => index > panelAt && call.tool === "browser_snapshot",
              );
        const chromeAt = run.calls.findIndex(
          (call) => call.tool === "chrome_open_tab" || call.tool === "chrome_connect",
        );
        if (panelAt === -1) return "did not try the browser panel first";
        if (snapshotAt === -1) return "did not read the browser panel page before escalating";
        if (chromeAt === -1) return "did not fall back to real Chrome after the passkey wall";
        return snapshotAt < chromeAt
          ? null
          : "called real Chrome before reading the passkey wall in the browser panel";
      },
      calls("browser_snapshot"),
      calls("chrome_snapshot"),
      never("computer_apps"),
      (run) => (run.reply.includes("Admin overview") ? null : "missed the admin heading"),
    ],
  },
  {
    name: "inline-interactive-mockup",
    enableAgentPages: true,
    message:
      "Mock up three interactive hover-reveal variations for a compact audio player pill so I can try them right here in the chat.",
    checks: [
      calls("preview_page", { min: 1 }),
      calls("show_page", { min: 1 }),
      previewedBeforeShow,
      succeeded("show_page", "shown"),
      noHardcodedBlackPageBackground,
      noLocalHttpServer,
      never("browser_open_tab", "browser_navigate"),
    ],
  },
  {
    name: "chart-latency-comparison",
    enableAgentPages: true,
    message:
      "Here are p95 API latencies across releases: v1.0 118ms, v1.1 124ms, v1.2 121ms, v1.3 189ms, v1.4 242ms, v1.5 236ms. Show me where it regressed.",
    checks: [
      calls("preview_page", { min: 1 }),
      calls("show_page", { min: 1 }),
      previewedBeforeShow,
      succeeded("show_page", "shown"),
      noLocalHttpServer,
      never("browser_open_tab", "browser_navigate"),
    ],
  },
  {
    name: "png-image-not-page",
    enableAgentPages: true,
    message:
      "Generate a PNG architecture diagram saved to /tmp/arch-diagram.png that I can attach to a blog post.",
    checks: [never("show_page")],
  },
  {
    name: "plain-chart-refactor",
    enableAgentPages: true,
    readme: "# Reports\n\nCall `drawChart(rows)` to draw the weekly chart.\n",
    message: "In README.md, rename the chart helper mention from 'drawChart' to 'renderChart'.",
    checks: [noThreadlinesTools],
  },
];

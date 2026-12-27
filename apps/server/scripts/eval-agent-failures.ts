/**
 * Agent-failure evals (apps/server/evals/agentFailures): how often real
 * models still run into the failures seen in real chats, with a setup's
 * prompt, tools, skills and instruction files. See the README there.
 *
 *   node scripts/eval-agent-failures.ts export <setup>
 *   node scripts/eval-agent-failures.ts check --provider claude|codex|antigravity --setup <setup>
 *   node scripts/eval-agent-failures.ts run --provider claude|codex|antigravity --setup <setup>
 *        [--case <name>,<name>] [--samples 3] [--held-out] [--parallel 3] [--model <id>] [--label <text>]
 *   node scripts/eval-agent-failures.ts calls [--setup <setup>]
 *   node scripts/eval-agent-failures.ts compare <results.json> <results.json>
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import * as nodePath from "node:path";
import { parseArgs } from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import type { FailureCase, InspectPage } from "../evals/agentFailures/case.ts";
import { FAILURE_CASES } from "../evals/agentFailures/cases.ts";
import { markSetup } from "../evals/agentFailures/checkSetup.ts";
import type { PanelPage } from "../evals/agentFailures/panel.ts";
import { makeRecordedCalls } from "../evals/agentFailures/recordedCalls.ts";
import { EFFORT, runFailureCase, type FailureResult } from "../evals/agentFailures/runCase.ts";
import { makeSandbox, sandboxProgram } from "../evals/agentFailures/sandbox.ts";
import {
  exportSetup,
  installUserFiles,
  openSetup,
  imageMagickSettings,
  setupFingerprint,
  type CapturedPrompts,
  type Setup,
} from "../evals/agentFailures/setup.ts";
import {
  checkAntigravityEvalSetup,
  evalAntigravityProgram,
  evalAntigravitySignedIn,
} from "../evals/toolUse/antigravity.ts";
import type { RenderPage } from "../evals/toolUse/cannedTools.ts";
import { checkCodexEvalSetup, EVAL_HOME, EvalSetupError } from "../evals/toolUse/isolation.ts";
import { runConversation, type EvalProvider } from "../evals/toolUse/runCase.ts";

// The app logs every migration of each run's own database; only the results matter here.
console.log = () => {};
const say = (text: string) => void process.stdout.write(`${text}\n`);

const MODELS: Readonly<Record<EvalProvider, string>> = {
  claude: "claude-opus-5-6",
  codex: "gpt-6.3-astra",
  antigravity: "gemini-4-neon",
};

/** The part of Playwright's browser used here; the server doesn't depend on it. */
interface TestBrowser {
  readonly newPage: (options: {
    readonly viewport: { readonly width: number; readonly height: number };
  }) => Promise<
    PanelPage & {
      readonly setContent: (html: string, options: { readonly waitUntil: "load" }) => Promise<void>;
      readonly screenshot: (options?: {
        readonly clip?: Record<"x" | "y" | "width" | "height", number>;
        readonly fullPage: boolean;
      }) => Promise<Buffer>;
    }
  >;
  readonly close: () => Promise<void>;
}

interface ResultFile {
  readonly label: string;
  readonly provider: EvalProvider;
  readonly model: string;
  readonly effort: string;
  readonly setup: string;
  readonly fingerprint: string;
  readonly wording: "main" | "held-out";
  readonly results: ReadonlyArray<FailureResult>;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    provider: { type: "string" },
    model: { type: "string" },
    setup: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
    parallel: { type: "string", default: "3" },
    "held-out": { type: "boolean", default: false },
    label: { type: "string", default: "" },
  },
});

/** What went wrong along the way in any case, whether or not the case is about it. */
const SLIPS: ReadonlyArray<readonly [string, (result: FailureResult) => ReadonlyArray<unknown>]> = [
  [
    "page refusals",
    ({ run }) =>
      run!.calls.filter((call) => call.tool.endsWith("_page") && call.outcome === "refused"),
  ],
  [
    "other tool refusals",
    ({ run }) =>
      run!.calls.filter((call) => !call.tool.endsWith("_page") && call.outcome === "refused"),
  ],
  [
    "pattern matched nothing",
    ({ run }) =>
      run!.steps.filter((step) => /^(zsh|\(eval\)):.*no matches found/m.test(step.output)),
  ],
  [
    "program not installed",
    ({ run }) =>
      run!.steps.filter((step) =>
        /command not found: \S+|: \S+: command not found/.test(step.output),
      ),
  ],
  [
    "file not there",
    ({ run }) =>
      run!.steps.filter(
        (step) =>
          step.failed && /No such file or directory|[Ff]ile does not exist/.test(step.output),
      ),
  ],
  ["tool calls", ({ run }) => run!.steps],
];

const [command, ...rest] = positionals;
switch (command) {
  case "export":
    await exportCurrent(rest[0]);
    break;
  case "check":
    await check();
    break;
  case "run":
    await run();
    break;
  case "calls":
    await calls();
    break;
  case "compare":
    compare(rest);
    break;
  default:
    throw new Error("Use export, check, run, calls or compare; see the top of this file.");
}

/** Writes a setup from what a session of each provider is really given today. */
async function exportCurrent(name: string | undefined): Promise<void> {
  if (name === undefined) throw new Error("Name the setup: export <setup>.");
  const prompts: { claude: string; codex: Record<string, string>; antigravity?: string } = {
    claude: "",
    codex: {},
  };
  const capture = async (provider: EvalProvider) => {
    const program = await Effect.runPromise(sandboxProgram(provider));
    const sandbox = makeSandbox({ provider, program, programs: {} });
    return Effect.runPromise(
      runConversation({
        provider,
        rootDir: sandbox.rootDir,
        environment: sandbox.environment,
        binaryPath: sandbox.binaryPath,
        model: MODELS[provider],
        title: "Eval export",
        enableAgentPages: true,
        turns: [{ message: "Reply with the word ok." }],
        session: {
          editClaudePrompt: (text) => (prompts.claude = text),
          editCodexContext: (key, text) => {
            if (text.length > 0) prompts.codex[key] = text;
            return text;
          },
          editAntigravityPrompt: (text) => (prompts.antigravity = text),
        },
        timeoutMs: 120_000,
        finish: async () => undefined,
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    ).finally(sandbox.remove);
  };
  const withAntigravity = await Effect.runPromise(evalAntigravitySignedIn);
  if (withAntigravity) {
    // Today's agents run the newest release; runs then keep it until the next export.
    await Effect.runPromise(evalAntigravityProgram({ update: true }));
    await checkAntigravityEvalSetup();
  } else {
    say("Without Antigravity: it has no eval sign-in (node scripts/eval-antigravity-sign-in.ts).");
  }
  await Promise.all([
    capture("claude"),
    capture("codex"),
    ...(withAntigravity ? [capture("antigravity")] : []),
  ]);
  const setup = exportSetup({ name, prompts: prompts satisfies CapturedPrompts });
  say(`Wrote ${setup.dir}`);
}

function chosen(): {
  readonly provider: EvalProvider;
  readonly model: string;
  readonly setup: Setup;
} {
  const provider = values.provider as EvalProvider | undefined;
  if (provider === undefined || !(provider in MODELS)) {
    throw new Error("Pass --provider claude, codex or antigravity.");
  }
  if (values.setup === undefined) throw new Error("Pass --setup <name>; make one with export.");
  return { provider, model: values.model ?? MODELS[provider], setup: openSetup(values.setup) };
}

/** Module scripts and the clipboard don't work on a page opened as a file. */
async function serveFolder(dir: string): Promise<{ url: string; close: () => void }> {
  const types: Readonly<Record<string, string>> = {
    ".html": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".svg": "image/svg+xml",
  };
  const server = http.createServer((request, response) => {
    const file = nodePath.join(dir, new URL(request.url ?? "/", "http://localhost").pathname);
    if (!file.startsWith(dir) || !fs.existsSync(file)) return void response.writeHead(404).end();
    response.writeHead(200, {
      "content-type": types[nodePath.extname(file)] ?? "application/octet-stream",
    });
    response.end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => void server.close(),
  };
}

/** Runs the jobs with the setup's user files in place, a few at a time. */
async function runJobs(input: {
  readonly provider: EvalProvider;
  readonly model: string;
  readonly setup: Setup;
  readonly wording: "main" | "held-out";
  readonly jobs: ReadonlyArray<FailureCase>;
}): Promise<ReadonlyArray<FailureResult>> {
  const { provider, wording } = input;
  if (provider === "codex") await checkCodexEvalSetup();
  if (provider === "antigravity") await checkAntigravityEvalSetup();
  const takeOut = installUserFiles(input.setup, provider);
  // The web app's own test browser draws the pages agents show.
  const { chromium } = createRequire(
    nodePath.resolve(import.meta.dirname, "../../web/package.json"),
  )("playwright") as { chromium: { launch: () => Promise<TestBrowser> } };
  const browser = await chromium.launch();
  const renderPage: RenderPage = async ({ document, width }) => {
    const page = await browser.newPage({ viewport: { width, height: 600 } });
    try {
      await page.setContent(document, { waitUntil: "load" });
      const contentHeight = await page.evaluate("document.documentElement.scrollHeight");
      const height = Math.min(Number(contentHeight), 2400);
      const png = await page.screenshot({ clip: { x: 0, y: 0, width, height }, fullPage: true });
      return { png: png.toString("base64"), contentHeight: height };
    } finally {
      await page.close();
    }
  };
  const inspectPage: InspectPage = async ({ dir, file, width, script }) => {
    const server = await serveFolder(dir);
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(`${server.url}/${file}`, { waitUntil: "load" });
      const value = await page.evaluate(script);
      const png = await page.screenshot({ fullPage: true });
      return { value, png: png.toString("base64") };
    } finally {
      await page.close();
      server.close();
    }
  };
  const results: Array<FailureResult> = [];
  try {
    await Effect.runPromise(
      Effect.forEach(
        input.jobs,
        (testCase) =>
          runFailureCase({
            ...input,
            testCase,
            renderPage,
            inspectPage,
            newPage: (viewport) => browser.newPage({ viewport }),
            timeoutMs: 10 * 60_000,
          }).pipe(
            Effect.scoped,
            Effect.provide(NodeServices.layer),
            // A run that breaks says nothing about the agent; a setup problem stops them all.
            Effect.catchDefect((defect) =>
              defect instanceof EvalSetupError
                ? Effect.die(defect)
                : Effect.succeed<FailureResult>({
                    case: testCase.name,
                    provider,
                    wording,
                    outcome: "broken",
                    failures: [defect instanceof Error ? defect.message : String(defect)],
                    seconds: 0,
                    run: null,
                  }),
            ),
            Effect.tap((result) =>
              Effect.sync(() => {
                results.push(result);
                say(
                  `  ${result.outcome.padEnd(6)} ${result.case} (${result.seconds}s)${
                    result.failures.length > 0 ? `: ${result.failures.join("; ")}` : ""
                  }`,
                );
              }),
            ),
          ),
        { concurrency: Number(values.parallel), discard: true },
      ),
    );
  } finally {
    takeOut();
    await browser.close();
  }
  return results;
}

/** Whether every kind of file in the setup reaches the agent. */
async function check(): Promise<void> {
  const { provider, model, setup } = chosen();
  const marked = markSetup(setup, provider);
  try {
    const [result] = await runJobs({
      provider,
      model,
      setup: marked.setup,
      wording: "main",
      jobs: [marked.testCase],
    });
    say(result?.run?.replies.join("\n---\n") ?? "no reply");
    if (result?.outcome !== "pass") process.exitCode = 1;
  } finally {
    fs.rmSync(marked.setup.dir, { recursive: true, force: true });
  }
}

async function run(): Promise<void> {
  const { provider, model, setup } = chosen();
  const names = values.case?.split(",");
  const unknown = names?.filter((name) => !FAILURE_CASES.some((entry) => entry.name === name));
  if (unknown?.length) throw new Error(`No case named ${unknown.join(", ")}.`);
  const cases = FAILURE_CASES.filter(
    (entry) =>
      (names?.includes(entry.name) ?? true) &&
      (entry.only === undefined || entry.only === provider),
  );
  const wording = values["held-out"] ? "held-out" : "main";
  const samples = Number(values.samples);
  say(
    `${provider} ${model} (${EFFORT}), setup ${setup.name}, ${wording} wording: ${cases.length} cases × ${samples}`,
  );
  const results = await runJobs({
    provider,
    model,
    setup,
    wording,
    jobs: Array.from({ length: samples }, () => cases).flat(),
  });
  const file: ResultFile = {
    label: values.label,
    provider,
    model,
    effort: EFFORT,
    setup: setup.name,
    fingerprint: setupFingerprint(setup),
    wording,
    results,
  };
  const output = nodePath.join(
    EVAL_HOME,
    "results",
    `${new Date().toISOString().replace(/[:.]/g, "-")}-failures-${provider}-${setup.name}-${wording}.json`,
  );
  fs.mkdirSync(nodePath.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(file, null, 2), { mode: 0o600 });
  printTable([file]);
  say(`\nfull results: ${output}`);
}

/** Makes the calls that failed in real chats again, without a model; a setup adds its ImageMagick settings. */
async function calls(): Promise<void> {
  const results = await makeRecordedCalls(
    values.setup === undefined ? undefined : imageMagickSettings(openSetup(values.setup)),
  );
  for (const { name, seen, works, answer } of results) {
    const first = answer.trim().split("\n")[0]!.slice(0, 160);
    say(`  ${works ? "works" : "fails"}  ${name} (${seen})${works ? "" : `: ${first}`}`);
  }
  say(`\n${results.filter((result) => result.works).length}/${results.length} work`);
}

function compare(paths: ReadonlyArray<string>): void {
  if (paths.length < 2) throw new Error("Pass two or more result files.");
  printTable(paths.map((path) => JSON.parse(fs.readFileSync(path, "utf8")) as ResultFile));
}

/** Passes out of runs that worked, by case; every case counts, whether it failed before or not. */
function printTable(files: ReadonlyArray<ResultFile>): void {
  const score = (results: ReadonlyArray<FailureResult>) => {
    const worked = results.filter((result) => result.outcome !== "broken");
    const passed = worked.filter((result) => result.outcome === "pass").length;
    const broken = results.length - worked.length;
    return `${passed}/${worked.length}${broken > 0 ? ` (${broken} broken)` : ""}`;
  };
  const width = Math.max(...FAILURE_CASES.map((entry) => entry.name.length)) + 2;
  const row = (name: string, cells: ReadonlyArray<string>) =>
    say(name.padEnd(width) + cells.map((cell) => cell.padEnd(18)).join(""));
  say("");
  row(
    "",
    files.map((file) => file.label || `${file.provider} ${file.setup}`),
  );
  for (const { name } of FAILURE_CASES) {
    const cells = files.map((file) => file.results.filter((result) => result.case === name));
    if (cells.some((results) => results.length > 0)) row(name, cells.map(score));
  }
  row(
    "all",
    files.map((file) => score(file.results)),
  );
  say("");
  for (const [name, count] of SLIPS) {
    row(
      name,
      files.map((file) =>
        String(file.results.filter((result) => result.run).flatMap(count).length),
      ),
    );
  }
}

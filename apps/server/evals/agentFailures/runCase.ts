/**
 * Runs one agent-failure case: a real agent with a setup's prompt, tools,
 * skills and instruction files, in a sandboxed copy of the situation the
 * failure came from, then the case's checks on what it did.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";

import * as Effect from "effect/Effect";

import { runConversation, type EvalProvider } from "../toolUse/runCase.ts";
import type { RenderPage } from "../toolUse/cannedTools.ts";
import type { FailureCase, FailureRun, InspectPage } from "./case.ts";
import { makeBrowserPanel } from "./panel.ts";
import { makeSandbox, sandboxProgram } from "./sandbox.ts";
import { workspaceIn } from "./scenes.ts";
import {
  applyToolText,
  editCodexContext,
  editPromptSections,
  imageMagickSettings,
  projectFiles,
  type Setup,
} from "./setup.ts";
import { readTranscript } from "./transcript.ts";

export interface FailureResult {
  readonly case: string;
  readonly provider: EvalProvider;
  readonly wording: "main" | "held-out";
  /** `broken`: the run itself didn't work, so it says nothing about the agent. */
  readonly outcome: "pass" | "fail" | "broken";
  readonly failures: ReadonlyArray<string>;
  readonly seconds: number;
  readonly run:
    | (Omit<FailureRun, "workspaceDir" | "provider" | "inspectPage"> & {
        /** What it left changed in the workspace, for reading later. */
        readonly diff: string;
      })
    | null;
}

export const EFFORT = "high";

/** What each provider calls its reasoning level. */
const EFFORT_OPTION: Readonly<Record<EvalProvider, string>> = {
  claude: "effort",
  codex: "reasoningEffort",
  antigravity: "thought_level",
};

const leftChanged = (cwd: string) => {
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  git("add", "--all", "--intent-to-add");
  return git("diff", "HEAD").slice(0, 60_000);
};

export function runFailureCase(input: {
  readonly provider: EvalProvider;
  readonly model: string;
  readonly testCase: FailureCase;
  readonly wording: "main" | "held-out";
  readonly setup: Setup;
  readonly renderPage: RenderPage;
  readonly inspectPage: InspectPage;
  readonly newPage: Parameters<typeof makeBrowserPanel>[0];
  readonly timeoutMs: number;
}): Effect.Effect<FailureResult, never, Effect.Services<ReturnType<typeof runConversation>>> {
  const { provider, testCase, setup } = input;
  const startedAt = Date.now();
  const result = (
    outcome: FailureResult["outcome"],
    failures: ReadonlyArray<string>,
    run: FailureResult["run"],
  ): FailureResult => ({
    case: testCase.name,
    provider,
    wording: input.wording,
    outcome,
    failures,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    run,
  });
  return Effect.acquireUseRelease(
    Effect.map(sandboxProgram(provider), (program) =>
      makeSandbox({
        provider,
        program,
        programs: testCase.programs ?? {},
        imageMagick: imageMagickSettings(setup),
        ...(testCase.connector ? { connector: testCase.connector } : {}),
      }),
    ),
    (sandbox) =>
      runConversation({
        provider,
        model: input.model,
        modelOptions: [{ id: EFFORT_OPTION[provider], value: EFFORT }],
        title: testCase.title,
        enableAgentPages: true,
        rootDir: sandbox.rootDir,
        environment: sandbox.environment,
        binaryPath: sandbox.binaryPath,
        renderPage: input.renderPage,
        browserPanel: makeBrowserPanel(input.newPage, sandbox.rootDir),
        toolText: (tool) => applyToolText(setup, tool),
        session: {
          readInstructionFiles: true,
          editClaudePrompt: (text) => editPromptSections(setup, "claude", text),
          editAntigravityPrompt: (text) => editPromptSections(setup, "antigravity", text),
          editCodexContext: (key, text) => editCodexContext(setup, key, text),
          ...(testCase.connector ? { standInServer: testCase.connector.name } : {}),
        },
        ...(testCase.answers
          ? { answers: (workspaceDir) => testCase.answers!({ workspaceDir, provider }) }
          : {}),
        prepare: (workspaceDir) => {
          fs.rmSync(nodePath.join(workspaceDir, "README.md"), { force: true });
          testCase.prepare(
            workspaceIn(workspaceDir, sandbox.environment, () => projectFiles(setup)),
          );
        },
        turns: testCase.turns(provider).map((turn) => ({
          message: input.wording === "main" ? turn.message : turn.heldOut,
          ...(turn.before ? { before: turn.before } : {}),
        })),
        timeoutMs: input.timeoutMs,
        finish: async (outcome) => {
          const unfinished = outcome.turns.filter((turn) => turn.state !== "completed");
          const { steps } = readTranscript(provider, outcome.workspaceDir);
          const run: FailureRun = {
            provider,
            workspaceDir: outcome.workspaceDir,
            steps,
            calls: outcome.calls,
            replies: outcome.turns.map((turn) => turn.messages.at(-1) ?? ""),
            messages: outcome.turns.map((turn) => turn.messages),
            inspectPage: input.inspectPage,
          };
          const { workspaceDir: _dir, provider: _provider, inspectPage: _inspect, ...rest } = run;
          const kept = { ...rest, diff: leftChanged(outcome.workspaceDir) };
          if (unfinished.length > 0) {
            return result(
              "broken",
              unfinished.map((turn) => `turn ended ${turn.state}`),
              kept,
            );
          }
          const found = await Promise.all(testCase.checks.map(async (check) => check(run)));
          const failures = found.filter((failure) => failure !== null);
          return result(failures.length === 0 ? "pass" : "fail", failures, kept);
        },
      }),
    (sandbox) => Effect.sync(sandbox.remove),
  ) as never;
}

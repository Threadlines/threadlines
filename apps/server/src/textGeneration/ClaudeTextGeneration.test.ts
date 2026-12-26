import { ClaudeSettings, ProviderInstanceId } from "@threadlines/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { createModelSelection } from "@threadlines/shared/model";
import { expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { type TextGenerationShape } from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "./TextGenerationUtils.ts";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const ClaudeTextGenerationTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "threadlines-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function batchQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function makeFakeClaudeBinary(dir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = path.join(dir, "bin");
    const claudePath = path.join(binDir, process.platform === "win32" ? "claude.cmd" : "claude");
    yield* fs.makeDirectory(binDir, { recursive: true });

    if (process.platform === "win32") {
      const ps1Path = path.join(binDir, "fake-claude.ps1");
      yield* fs.writeFileString(
        ps1Path,
        [
          "$argsText = $args -join ' '",
          "$stdinContent = [Console]::In.ReadToEnd()",
          "if ($env:T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN) {",
          "  if (-not $argsText.Contains($env:T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN)) {",
          '    [Console]::Error.WriteLine("args missing expected content: $argsText")',
          "    exit 2",
          "  }",
          "}",
          "if ($env:T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN) {",
          "  if ($argsText.Contains($env:T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN)) {",
          '    [Console]::Error.WriteLine("args contained forbidden content: $argsText")',
          "    exit 3",
          "  }",
          "}",
          "if ($env:T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN) {",
          "  if (-not $stdinContent.Contains($env:T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN)) {",
          "    [Console]::Error.WriteLine('stdin missing expected content')",
          "    exit 4",
          "  }",
          "}",
          "if ($env:T3_FAKE_CLAUDE_HOME_MUST_BE -and $env:HOME -ne $env:T3_FAKE_CLAUDE_HOME_MUST_BE) {",
          '  [Console]::Error.WriteLine("HOME was $env:HOME")',
          "  exit 5",
          "}",
          "if ($env:T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE -and $env:CLAUDE_CODE_DISABLE_CLAUDE_MDS -ne $env:T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE) {",
          '  [Console]::Error.WriteLine("CLAUDE_CODE_DISABLE_CLAUDE_MDS was $env:CLAUDE_CODE_DISABLE_CLAUDE_MDS")',
          "  exit 6",
          "}",
          "if ($env:T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET -and $null -ne $env:CLAUDE_CODE_DISABLE_CLAUDE_MDS) {",
          '  [Console]::Error.WriteLine("CLAUDE_CODE_DISABLE_CLAUDE_MDS was unexpectedly set: $env:CLAUDE_CODE_DISABLE_CLAUDE_MDS")',
          "  exit 7",
          "}",
          "if ($env:T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE -and $env:CLAUDE_CODE_DISABLE_TERMINAL_TITLE -ne $env:T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE) {",
          '  [Console]::Error.WriteLine("CLAUDE_CODE_DISABLE_TERMINAL_TITLE was $env:CLAUDE_CODE_DISABLE_TERMINAL_TITLE")',
          "  exit 8",
          "}",
          "if ($env:T3_FAKE_CLAUDE_STDERR) {",
          "  [Console]::Error.WriteLine($env:T3_FAKE_CLAUDE_STDERR)",
          "}",
          "[Console]::Out.Write($env:T3_FAKE_CLAUDE_OUTPUT)",
          "if ($env:T3_FAKE_CLAUDE_EXIT_CODE) { exit [int]$env:T3_FAKE_CLAUDE_EXIT_CODE }",
          "exit 0",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        claudePath,
        [
          "@echo off",
          `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${batchQuote(ps1Path)} %*`,
          "exit /b %ERRORLEVEL%",
          "",
        ].join("\r\n"),
      );
      return binDir;
    }

    yield* fs.writeFileString(
      claudePath,
      [
        "#!/bin/sh",
        'args="$*"',
        'stdin_content="$(cat)"',
        'if [ -n "$T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN" ]; then',
        '  printf "%s" "$args" | grep -F -- "$T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN" >/dev/null || {',
        '    printf "%s\\n" "args missing expected content" >&2',
        "    exit 2",
        "  }",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN" ]; then',
        '  if printf "%s" "$args" | grep -F -- "$T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN" >/dev/null; then',
        '    printf "%s\\n" "args contained forbidden content" >&2',
        "    exit 3",
        "  fi",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN" ]; then',
        '  printf "%s" "$stdin_content" | grep -F -- "$T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN" >/dev/null || {',
        '    printf "%s\\n" "stdin missing expected content" >&2',
        "    exit 4",
        "  }",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_HOME_MUST_BE" ] && [ "$HOME" != "$T3_FAKE_CLAUDE_HOME_MUST_BE" ]; then',
        '  printf "%s\\n" "HOME was $HOME" >&2',
        "  exit 5",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE" ] && [ "$CLAUDE_CODE_DISABLE_CLAUDE_MDS" != "$T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE" ]; then',
        '  printf "%s\\n" "CLAUDE_CODE_DISABLE_CLAUDE_MDS was $CLAUDE_CODE_DISABLE_CLAUDE_MDS" >&2',
        "  exit 6",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET" ] && [ -n "${CLAUDE_CODE_DISABLE_CLAUDE_MDS+x}" ]; then',
        '  printf "%s\\n" "CLAUDE_CODE_DISABLE_CLAUDE_MDS was unexpectedly set: $CLAUDE_CODE_DISABLE_CLAUDE_MDS" >&2',
        "  exit 7",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE" ] && [ "$CLAUDE_CODE_DISABLE_TERMINAL_TITLE" != "$T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE" ]; then',
        '  printf "%s\\n" "CLAUDE_CODE_DISABLE_TERMINAL_TITLE was $CLAUDE_CODE_DISABLE_TERMINAL_TITLE" >&2',
        "  exit 8",
        "fi",
        'if [ -n "$T3_FAKE_CLAUDE_STDERR" ]; then',
        '  printf "%s\\n" "$T3_FAKE_CLAUDE_STDERR" >&2',
        "fi",
        'printf "%s" "$T3_FAKE_CLAUDE_OUTPUT"',
        'exit "${T3_FAKE_CLAUDE_EXIT_CODE:-0}"',
        "",
      ].join("\n"),
    );
    yield* fs.chmod(claudePath, 0o755);
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    homeMustBe?: string;
    disableClaudeMdsMustBe?: string | "unset";
    disableTerminalTitleMustBe?: string;
    environment?: NodeJS.ProcessEnv;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGenerationShape) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir);
    const previousPath = process.env.PATH;
    const previousOutput = process.env.T3_FAKE_CLAUDE_OUTPUT;
    const previousExitCode = process.env.T3_FAKE_CLAUDE_EXIT_CODE;
    const previousStderr = process.env.T3_FAKE_CLAUDE_STDERR;
    const previousArgsMustContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
    const previousArgsMustNotContain = process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
    const previousStdinMustContain = process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
    const previousHomeMustBe = process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;
    const previousDisableMdsMustBe = process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE;
    const previousDisableMdsMustBeUnset = process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET;
    const previousDisableTitleMustBe = process.env.T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE;
    const previousDisableMds = process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
    const previousDisableTitle = process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE;

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${binDir}${process.platform === "win32" ? ";" : ":"}${previousPath ?? ""}`;
        process.env.T3_FAKE_CLAUDE_OUTPUT = input.output;

        if (input.exitCode !== undefined) {
          process.env.T3_FAKE_CLAUDE_EXIT_CODE = String(input.exitCode);
        } else {
          delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
        }

        if (input.stderr !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDERR = input.stderr;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDERR;
        }

        if (input.argsMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = input.argsMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
        }

        if (input.argsMustNotContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = input.argsMustNotContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
        }

        if (input.stdinMustContain !== undefined) {
          process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = input.stdinMustContain;
        } else {
          delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
        }

        if (input.homeMustBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_HOME_MUST_BE = input.homeMustBe;
        } else {
          delete process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;
        }

        delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
        delete process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE;

        if (input.disableClaudeMdsMustBe === "unset") {
          delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE;
          process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET = "1";
        } else if (input.disableClaudeMdsMustBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE = input.disableClaudeMdsMustBe;
          delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET;
        } else {
          delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE;
          delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET;
        }

        if (input.disableTerminalTitleMustBe !== undefined) {
          process.env.T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE = input.disableTerminalTitleMustBe;
        } else {
          delete process.env.T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE;
        }
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = previousPath;

          if (previousOutput === undefined) {
            delete process.env.T3_FAKE_CLAUDE_OUTPUT;
          } else {
            process.env.T3_FAKE_CLAUDE_OUTPUT = previousOutput;
          }

          if (previousExitCode === undefined) {
            delete process.env.T3_FAKE_CLAUDE_EXIT_CODE;
          } else {
            process.env.T3_FAKE_CLAUDE_EXIT_CODE = previousExitCode;
          }

          if (previousStderr === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDERR;
          } else {
            process.env.T3_FAKE_CLAUDE_STDERR = previousStderr;
          }

          if (previousArgsMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN = previousArgsMustContain;
          }

          if (previousArgsMustNotContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN = previousArgsMustNotContain;
          }

          if (previousStdinMustContain === undefined) {
            delete process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN;
          } else {
            process.env.T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN = previousStdinMustContain;
          }

          if (previousHomeMustBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_HOME_MUST_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_HOME_MUST_BE = previousHomeMustBe;
          }

          if (previousDisableMdsMustBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE = previousDisableMdsMustBe;
          }

          if (previousDisableMdsMustBeUnset === undefined) {
            delete process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET;
          } else {
            process.env.T3_FAKE_CLAUDE_DISABLE_MDS_MUST_BE_UNSET = previousDisableMdsMustBeUnset;
          }

          if (previousDisableTitleMustBe === undefined) {
            delete process.env.T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE;
          } else {
            process.env.T3_FAKE_CLAUDE_DISABLE_TITLE_MUST_BE = previousDisableTitleMustBe;
          }

          if (previousDisableMds === undefined) {
            delete process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS;
          } else {
            process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = previousDisableMds;
          }

          if (previousDisableTitle === undefined) {
            delete process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE;
          } else {
            process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = previousDisableTitle;
          }
        }),
    );

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      input.environment ? { ...process.env, ...input.environment } : undefined,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(ClaudeTextGenerationTestLayer)("ClaudeTextGeneration", (it) => {
  it.effect("forwards Claude thinking settings for Haiku without passing effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            subject: "Add important change",
            body: "",
          },
        }),
        argsMustContain:
          '--settings {"alwaysThinkingEnabled":false,"workflowKeywordTriggerEnabled":false,"disableAllHooks":true}',
        argsMustNotContain: "--effort",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/claude-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-haiku-4-5", [
                { id: "thinking", value: false },
                { id: "effort", value: "high" },
              ]),
            },
          });

          expect(generated.subject).toBe("Add important change");
        }),
    ),
  );

  it.effect("forwards Claude fast mode and supported effort", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Improve orchestration flow",
            body: "Body",
          },
        }),
        argsMustContain:
          '--effort max --settings {"fastMode":true,"workflowKeywordTriggerEnabled":false,"disableAllHooks":true}',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/claude-effect",
            commitSummary: "Improve orchestration",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6", [
                { id: "effort", value: "max" },
                { id: "fastMode", value: true },
              ]),
            },
          });

          expect(generated.title).toBe("Improve orchestration flow");
        }),
    ),
  );

  // Ultracode runs whole workflows of agents, which a commit message or PR
  // title never needs. A thread saved on the old "ultracode" level keeps its
  // Extra High effort here, and the word in a diff cannot start workflows.
  it.effect("runs a saved Claude ultracode choice at xhigh without ultracode", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Coordinate deeper agent work",
            body: "Body",
          },
        }),
        argsMustContain:
          '--effort xhigh --settings {"workflowKeywordTriggerEnabled":false,"disableAllHooks":true}',
        argsMustNotContain: "ultracode",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "feature/claude-ultracode",
            commitSummary: "Coordinate deeper agent work",
            diffSummary: "1 file changed",
            diffPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-8", [
                { id: "effort", value: "ultracode" },
              ]),
            },
          });

          expect(generated.title).toBe("Coordinate deeper agent work");
        }),
    ),
  );

  // The prompt quotes the user's message; with Bash or Edit available, a
  // message that asks for work would get it done by the title writer too.
  it.effect("runs Claude text generation with no tools", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Delete the build folder" } }),
        // The fake CLI joins argv with spaces, so the empty value shows as a
        // double space; PowerShell can drop an empty argument, so Windows
        // checks the flag alone.
        argsMustContain: "--tools  --strict-mcp-config",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Delete the build folder and run the tests.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          });

          expect(generated.title).toBe("Delete the build folder");
        }),
    ),
  );

  it.effect("runs Claude text generation with the configured Claude HOME", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeHome = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          homeMustBe: claudeHome,
          claudeConfig: { homePath: claudeHome },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-sonnet-4-6",
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("generates thread title and branch name together without persisting a session", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Fix reconnect backoff",
            branch: "fix/reconnect-backoff",
          },
        }),
        argsMustContain: "--no-session-persistence",
        stdinMustContain: "Return a JSON object with keys: title, branch.",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix reconnect backoff after restart.",
            includeBranch: true,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          });

          expect(generated.title).toBe("Fix reconnect backoff");
          expect(generated.branch).toBe("fix/reconnect-backoff");
        }),
    ),
  );

  it.effect("skips CLAUDE.md and terminal-title calls for thread titles and branch names", () =>
    Effect.gen(function* () {
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { title: "Fix login race" } }),
          argsMustContain: '"disableAllHooks":true',
          disableClaudeMdsMustBe: "1",
          disableTerminalTitleMustBe: "1",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Fix the login race condition.",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-haiku-4-5",
              },
            });
            expect(generated.title).toBe("Fix login race");
          }),
      );

      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-race" } }),
          argsMustContain: '"disableAllHooks":true',
          disableClaudeMdsMustBe: "1",
          disableTerminalTitleMustBe: "1",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "Fix the login race condition.",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-haiku-4-5",
              },
            });
            expect(generated.branch).toBe("fix/login-race");
          }),
      );
    }),
  );

  it.effect(
    "keeps CLAUDE.md enabled for commit messages and PR text while disabling hooks and terminal titles",
    () =>
      Effect.gen(function* () {
        yield* withFakeClaudeEnv(
          {
            output: JSON.stringify({
              structured_output: { subject: "Fix login race", body: "" },
            }),
            argsMustContain: '"disableAllHooks":true',
            disableClaudeMdsMustBe: "unset",
            disableTerminalTitleMustBe: "1",
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const generated = yield* textGeneration.generateCommitMessage({
                cwd: process.cwd(),
                branch: "fix/login-race",
                stagedSummary: "M auth.ts",
                stagedPatch: "diff --git a/auth.ts b/auth.ts",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: "claude-haiku-4-5",
                },
              });
              expect(generated.subject).toBe("Fix login race");
            }),
        );

        yield* withFakeClaudeEnv(
          {
            output: JSON.stringify({
              structured_output: {
                title: "Fix login race",
                body: "Prevent concurrent token refresh.",
              },
            }),
            argsMustContain: '"disableAllHooks":true',
            disableClaudeMdsMustBe: "unset",
            disableTerminalTitleMustBe: "1",
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const generated = yield* textGeneration.generatePrContent({
                cwd: process.cwd(),
                baseBranch: "main",
                headBranch: "fix/login-race",
                commitSummary: "Fix login race",
                diffSummary: "1 file changed",
                diffPatch: "diff --git a/auth.ts b/auth.ts",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: "claude-haiku-4-5",
                },
              });
              expect(generated.title).toBe("Fix login race");
            }),
        );
      }),
  );

  it.effect("respects an explicit CLAUDE_CODE_DISABLE_CLAUDE_MDS override on thread titles", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Fix login race" } }),
        environment: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "0" },
        disableClaudeMdsMustBe: "0",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix the login race condition.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-haiku-4-5",
            },
          });
          expect(generated.title).toBe("Fix login race");
        }),
    ),
  );
});

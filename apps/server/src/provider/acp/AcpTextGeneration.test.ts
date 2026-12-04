// @effect-diagnostics nodeBuiltinImport:off
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import { createModelSelection } from "@threadlines/shared/model";
import { expect } from "vite-plus/test";

import { CursorSettings, ProviderInstanceId } from "@threadlines/contracts";

import { ServerConfig } from "../../config.ts";
import { type TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import { makeAcpTextGeneration, sampleAcpPromptSuggestion } from "./AcpTextGeneration.ts";
import { TEST_ACP_DESCRIPTOR as CURSOR_ACP_DESCRIPTOR } from "./TestAcpDescriptor.test-helper.ts";
const decodeCursorSettings = Schema.decodeSync(CursorSettings);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mockAgentPath = path.join(__dirname, "../../../scripts/acp-mock-agent.ts");

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function batchQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

const CursorTextGenerationTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "threadlines-cursor-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function makeAcpAgentWrapper(dir: string, env: Record<string, string>): string {
  const binDir = path.join(dir, "bin");
  const agentPath = path.join(binDir, process.platform === "win32" ? "agent.cmd" : "agent");
  mkdirSync(binDir, { recursive: true });

  if (process.platform === "win32") {
    const wrapperPath = path.join(binDir, "agent-wrapper.cjs");
    writeFileSync(
      wrapperPath,
      [
        '"use strict";',
        'const { spawn } = require("node:child_process");',
        `const mockAgentPath = ${JSON.stringify(mockAgentPath)};`,
        `const env = ${JSON.stringify(env)};`,
        "const args = process.argv.slice(2);",
        'if (args[0] !== "acp") {',
        '  process.stderr.write("unexpected args: " + args.join(" ") + "\\n");',
        "  process.exit(11);",
        "}",
        "const child = spawn(process.execPath, [mockAgentPath], {",
        '  stdio: "inherit",',
        "  env: { ...process.env, ...env },",
        "});",
        "const terminate = (signal) => {",
        "  if (!child.killed) {",
        "    child.kill(signal);",
        "  }",
        "};",
        'process.once("SIGTERM", () => terminate("SIGTERM"));',
        'process.once("SIGINT", () => terminate("SIGINT"));',
        'child.once("error", (error) => {',
        '  process.stderr.write(String(error && error.stack ? error.stack : error) + "\\n");',
        "  process.exit(1);",
        "});",
        'child.once("exit", (code) => {',
        "  process.exit(code ?? 0);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      agentPath,
      [
        "@echo off",
        `${batchQuote(process.execPath)} ${batchQuote(wrapperPath)} %*`,
        "exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n"),
      "utf8",
    );
    return agentPath;
  }

  writeFileSync(
    agentPath,
    [
      "#!/bin/sh",
      ...Object.entries(env).map(([key, value]) => `export ${key}=${shellSingleQuote(value)}`),
      'if [ "$1" != "acp" ]; then',
      '  printf "%s\\n" "unexpected args: $*" >&2',
      "  exit 11",
      "fi",
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)}`,
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(agentPath, 0o755);
  return agentPath;
}

function withFakeAcpAgent<A, E, R>(
  env: Record<string, string>,
  effectFn: (textGeneration: TextGenerationShape) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "threadlines-cursor-text-acp-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        rmSync(tempDir, { recursive: true, force: true });
      }),
    );
    const agentPath = makeAcpAgentWrapper(tempDir, env);
    const config = decodeCursorSettings({ binaryPath: agentPath });
    const textGeneration = yield* makeAcpTextGeneration(CURSOR_ACP_DESCRIPTOR, config);
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

function waitForFileContent(path: string): Effect.Effect<string> {
  return Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + 5_000;
    for (;;) {
      const result = yield* Effect.exit(Effect.sync(() => readFileSync(path, "utf8")));
      if (Exit.isSuccess(result)) {
        return result.value;
      }
      {
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return yield* Effect.die(result.cause);
        }
      }
      yield* Effect.sleep(25);
    }
  });
}

it.layer(CursorTextGenerationTestLayer)("CursorTextGeneration", (it) => {
  it.effect("uses ACP model config options instead of raw CLI model ids", () => {
    const requestLogDir = mkdtempSync(path.join(os.tmpdir(), "threadlines-cursor-text-log-"));
    const requestLogPath = path.join(requestLogDir, "requests.ndjson");

    return withFakeAcpAgent(
      {
        T3_ACP_REQUEST_LOG_PATH: requestLogPath,
        T3_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          subject: "Add generated commit message",
          body: "- verify cursor acp model config path",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/cursor-text-generation",
            stagedSummary: "M apps/server/src/textGeneration/CursorTextGeneration.ts",
            stagedPatch:
              "diff --git a/apps/server/src/textGeneration/CursorTextGeneration.ts b/apps/server/src/textGeneration/CursorTextGeneration.ts",
            modelSelection: {
              ...createModelSelection(ProviderInstanceId.make("cursor"), "gpt-5.4", [
                { id: "reasoning", value: "xhigh" },
                { id: "fastMode", value: true },
                { id: "contextWindow", value: "1m" },
              ]),
            },
          });

          expect(generated.subject).toBe("Add generated commit message");
          expect(generated.body).toBe("- verify cursor acp model config path");

          const requests = readFileSync(requestLogPath, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line.length > 0)
            .map(
              (line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> },
            );

          expect(
            requests.find((request) => request.method === "initialize")?.params?.clientCapabilities,
          ).toMatchObject({
            _meta: {
              parameterizedModelPicker: true,
            },
          });
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model" &&
                request.params?.value === "gpt-5.4",
            ),
          ).toBe(true);
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "reasoning" &&
                request.params?.value === "extra-high",
            ),
          ).toBe(true);
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "context" &&
                request.params?.value === "1m",
            ),
          ).toBe(true);
          expect(
            requests.some(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "fast" &&
                request.params?.value === "true",
            ),
          ).toBe(true);
          expect(
            requests.find((request) => request.method === "session/prompt")?.params?.prompt,
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "text",
                text: expect.stringContaining("Staged patch:"),
              }),
            ]),
          );

          rmSync(requestLogDir, { recursive: true, force: true });
        }),
    );
  });

  it.effect("accepts json objects with extra assistant text around them", () =>
    withFakeAcpAgent(
      {
        T3_ACP_PROMPT_RESPONSE_TEXT:
          'Sure, here is the JSON:\n```json\n{\n  "subject": "Update README dummy comment with attribution and date",\n  "body": ""\n}\n```\nDone.',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/cursor-noisy-json",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "composer-2",
            },
          });

          expect(generated.subject).toBe("Update README dummy comment with attribution and date");
          expect(generated.body).toBe("");
        }),
    ),
  );

  it.effect("generates thread titles through Cursor ACP text generation", () =>
    withFakeAcpAgent(
      {
        T3_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          title: '"Trim reconnect spinner status after resume."',
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix the reconnect spinner after a resumed session.",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "composer-2",
            },
          });

          expect(generated.title).toBe("Trim reconnect spinner status after resume.");
        }),
    ),
  );

  it.effect("closes the ACP child process after text generation completes", () => {
    if (process.platform === "win32") {
      return Effect.void;
    }

    const exitLogDir = mkdtempSync(path.join(os.tmpdir(), "threadlines-cursor-text-exit-log-"));
    const exitLogPath = path.join(exitLogDir, "exit.log");

    return withFakeAcpAgent(
      {
        T3_ACP_EXIT_LOG_PATH: exitLogPath,
        T3_ACP_PROMPT_RESPONSE_TEXT: JSON.stringify({
          subject: "Close runtime after generation",
          body: "",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/cursor-runtime-close",
            stagedSummary: "M apps/server/src/textGeneration/CursorTextGeneration.ts",
            stagedPatch:
              "diff --git a/apps/server/src/textGeneration/CursorTextGeneration.ts b/apps/server/src/textGeneration/CursorTextGeneration.ts",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "composer-2",
            },
          });

          expect(generated.subject).toBe("Close runtime after generation");

          const exitLog = yield* waitForFileContent(exitLogPath);
          expect(exitLog).toContain("exit:0");

          rmSync(exitLogDir, { recursive: true, force: true });
        }),
    );
  });

  it.effect("samples a prompt suggestion in an isolated session and cleans it up", () =>
    Effect.gen(function* () {
      const tempDir = mkdtempSync(path.join(os.tmpdir(), "threadlines-suggestion-acp-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          rmSync(tempDir, { recursive: true, force: true });
        }),
      );
      const closedSessionIds: Array<string> = [];
      const agentPath = makeAcpAgentWrapper(tempDir, {
        T3_ACP_PROMPT_RESPONSE_TEXT: "Run the browser suite next",
      });
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;

      const sampled = yield* sampleAcpPromptSuggestion({
        descriptor: {
          ...CURSOR_ACP_DESCRIPTOR,
          isolateTextGeneration: true,
          onEphemeralSessionClosed: (sessionId) =>
            Effect.sync(() => {
              closedSessionIds.push(sessionId);
            }),
        },
        settings: decodeCursorSettings({ enabled: true, binaryPath: agentPath }),
        environment: process.env,
        commandSpawner,
        fileSystem,
        cwd: process.cwd(),
        prompt: "Predict the next user message.",
        model: "composer-2",
      });

      expect(sampled).toBe("Run the browser suite next");
      expect(closedSessionIds.length).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "aborts prompt sampling without falling back when the requested model is not offered",
    () =>
      Effect.gen(function* () {
        const tempDir = mkdtempSync(
          path.join(os.tmpdir(), "threadlines-suggestion-missing-model-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            rmSync(tempDir, { recursive: true, force: true });
          }),
        );
        const requestLogPath = path.join(tempDir, "requests.jsonl");
        const agentPath = makeAcpAgentWrapper(tempDir, {
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
          T3_ACP_PROMPT_RESPONSE_TEXT: "Should never be prompted",
        });
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;

        const sampled = yield* sampleAcpPromptSuggestion({
          descriptor: {
            ...CURSOR_ACP_DESCRIPTOR,
            isolateTextGeneration: true,
          },
          settings: decodeCursorSettings({ enabled: true, binaryPath: agentPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
          cwd: process.cwd(),
          prompt: "Predict the next user message.",
          model: "gemini-4-hydrogen-unavailable",
        });

        expect(sampled).toBeUndefined();
        const rawLog = readFileSync(requestLogPath, "utf8");
        expect(rawLog).not.toContain('"method":"session/prompt"');
      }).pipe(Effect.scoped),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CursorSettings } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";

import { makeLaunchGate, withLaunchGateClosed } from "../managedRuntime/LaunchGate.ts";
import { makeCursorTeamSwitchFlows, parseCursorTeamSwitchOutput } from "./CursorTeamSwitch.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);

type StandInOutcome =
  | { readonly kind: "switched"; readonly id: number; readonly name: string }
  | { readonly kind: "error"; readonly stderr: string }
  | { readonly kind: "unsupported" };

const makeStandInCursor = (outcome: StandInOutcome) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-cursor-switch-" });
    const scriptPath = path.join(dir, "stand-in-cursor.cjs");
    const argvPath = path.join(dir, "argv.ndjson");
    yield* fs.writeFileString(
      scriptPath,
      [
        '"use strict";',
        'const fs = require("node:fs");',
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        `const outcome = ${JSON.stringify(outcome)};`,
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        `const argvPath = ${JSON.stringify(argvPath)};`,
        'fs.appendFileSync(argvPath, JSON.stringify(process.argv.slice(2)) + "\\n");',
        'if (outcome.kind === "switched") {',
        '  process.stdout.write(JSON.stringify({ status: "switched", team: { id: outcome.id, name: outcome.name } }));',
        "  process.exit(0);",
        "}",
        'if (outcome.kind === "unsupported") {',
        "  process.stderr.write(\"error: unknown command 'team'\\n\");",
        "  process.exit(1);",
        "}",
        "process.stderr.write(outcome.stderr);",
        "process.exit(1);",
      ].join("\n"),
    );
    const binaryPath = path.join(dir, "cursor-agent");
    yield* fs.writeFileString(
      binaryPath,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    );
    yield* fs.chmod(binaryPath, 0o755);
    const invocations = fs.readFileString(argvPath).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((raw) =>
        raw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as ReadonlyArray<string>),
      ),
    );
    return { binaryPath, invocations };
  });

describe("parseCursorTeamSwitchOutput", () => {
  it("extracts the switched team name from json output", () => {
    expect(
      parseCursorTeamSwitchOutput({
        code: 0,
        stdout: JSON.stringify({ status: "switched", team: { id: 42, name: "Acme Corp" } }),
        stderr: "",
      }),
    ).toEqual({ ok: true, teamName: "Acme Corp" });
  });

  it("strips ANSI color and private CSI escapes from CLI errors", () => {
    expect(
      parseCursorTeamSwitchOutput({
        code: 1,
        stdout: "",
        stderr: "\x1b[?25l\x1b[31mYou are not a member of a team with id 99.\x1b[39m\x1b[?25h\n",
      }),
    ).toEqual({ ok: false, message: "You are not a member of a team with id 99." });
  });

  it("returns an upgrade hint for older CLIs without team support", () => {
    const parsed = parseCursorTeamSwitchOutput({
      code: 1,
      stdout: "",
      stderr: "error: unknown command 'team'\n",
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.message).toContain("cursor-agent update");
    }
  });
});

it.layer(NodeServices.layer, { excludeTestServices: true })("CursorTeamSwitch", (it) => {
  describe.skipIf(process.platform === "win32")("switch-workspace", () => {
    it.effect(
      "stops running sessions, invokes cursor-agent team switch with endpoint, and clears team memory",
      () =>
        Effect.gen(function* () {
          const standIn = yield* makeStandInCursor({
            kind: "switched",
            id: 202,
            name: "Acme Corp",
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const gate = makeLaunchGate();
          const lines: Array<string> = [];
          let stops = 0;
          let cleared = 0;
          const flows = makeCursorTeamSwitchFlows({
            settings: decodeCursorSettings({
              binaryPath: standIn.binaryPath,
              apiEndpoint: "https://api.example.cursor.sh",
            }),
            environment: process.env,
            spawner,
            gate,
            stopSessions: Effect.sync(() => {
              stops += 1;
            }),
            clearTeamMemory: () => {
              cleared += 1;
            },
          });

          yield* flows.run({
            flow: "switch-workspace",
            workspaceId: "202",
            report: (line) => Effect.sync(() => void lines.push(line)),
            requestPage: () => Effect.succeed(false),
            showCode: () => Effect.void,
            ask: () => Effect.succeed(null),
          });

          expect(stops).toBeGreaterThan(0);
          expect(cleared).toBe(1);
          expect(gate.busy).toBe(false);
          expect(yield* standIn.invocations).toEqual([
            ["-e", "https://api.example.cursor.sh", "team", "switch", "202", "--format", "json"],
          ]);
          expect(lines.at(-1)).toBe("Switched to Acme Corp.");
        }),
    );

    it.effect("surfaces clean CLI errors without clearing team memory and reopens the gate", () =>
      Effect.gen(function* () {
        const standIn = yield* makeStandInCursor({
          kind: "error",
          stderr: "\x1b[31mFailed to switch team: expired plan\x1b[39m\n",
        });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gate = makeLaunchGate();
        let cleared = 0;
        const flows = makeCursorTeamSwitchFlows({
          settings: decodeCursorSettings({ binaryPath: standIn.binaryPath }),
          environment: process.env,
          spawner,
          gate,
          stopSessions: Effect.void,
          clearTeamMemory: () => {
            cleared += 1;
          },
        });

        const error = yield* Effect.flip(
          flows.run({
            flow: "switch-workspace",
            workspaceId: "999",
            report: () => Effect.void,
            requestPage: () => Effect.succeed(false),
            showCode: () => Effect.void,
            ask: () => Effect.succeed(null),
          }),
        );

        expect(error.message).toBe("Failed to switch team: expired plan");
        expect(cleared).toBe(0);
        expect(gate.busy).toBe(false);
      }),
    );

    it.effect("rejects invalid team ids and concurrent switches while the gate is closed", () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const gate = makeLaunchGate();
        const flows = makeCursorTeamSwitchFlows({
          settings: decodeCursorSettings({ binaryPath: "/nonexistent/cursor-agent" }),
          environment: process.env,
          spawner,
          gate,
          stopSessions: Effect.void,
        });

        for (const invalidId of ["--help", '123" & whoami', "%PATH%"]) {
          const invalidError = yield* Effect.flip(
            flows.run({
              flow: "switch-workspace",
              workspaceId: invalidId,
              report: () => Effect.void,
              requestPage: () => Effect.succeed(false),
              showCode: () => Effect.void,
              ask: () => Effect.succeed(null),
            }),
          );
          expect(invalidError.message).toBe("Pick a workspace to switch to.");
        }

        const busyError = yield* withLaunchGateClosed(
          gate,
          {
            whenAlreadyClosed: () => ({ message: "already" }),
            whenStillHeld: () => ({ message: "held" }),
            stop: Effect.void,
          },
          Effect.flip(
            flows.run({
              flow: "switch-workspace",
              workspaceId: "202",
              report: () => Effect.void,
              requestPage: () => Effect.succeed(false),
              showCode: () => Effect.void,
              ask: () => Effect.succeed(null),
            }),
          ),
        );
        expect(busyError.message).toBe("Cursor is already switching teams.");
      }),
    );
  });
});

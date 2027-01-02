import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopLaunchScript } from "@threadlines/contracts";
import { isProcessAlive } from "@threadlines/shared/processTree";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopLaunchScripts from "./DesktopLaunchScripts.ts";
import { TEST_TIMEOUT_MS, WAIT_MS } from "./testing/limits.ts";

const watcherEntry = fileURLToPath(new URL("./scriptWatcher.ts", import.meta.url));

type Shown = ReadonlyArray<Pick<DesktopLaunchScript, "command" | "state">>;

const until = (isTrue: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + WAIT_MS;
    while (!isTrue() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

/** The app's scripts over a list file of the test's own, and what its windows were told. */
const withScripts = (
  stored: string | null,
  test: (input: {
    readonly scripts: DesktopLaunchScripts.DesktopLaunchScriptsShape;
    readonly listFile: string;
    /** Waits until the windows show exactly this. */
    readonly shows: (expected: Shown) => Effect.Effect<void>;
  }) => Effect.Effect<void, DesktopLaunchScripts.DesktopLaunchScriptsFileError>,
  scriptWatcherPath = watcherEntry,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "threadlines-launch-scripts-"))),
    (folder) => {
      const launchScriptsPath = path.join(folder, "launch-scripts.json");
      if (stored !== null) fs.writeFileSync(launchScriptsPath, stored);
      let shown: Shown = [];
      const layer = DesktopLaunchScripts.layer.pipe(
        Layer.provide(
          Layer.mock(ElectronWindow.ElectronWindow)({
            sendAll: (_channel, scripts) =>
              Effect.sync(() => {
                shown = (scripts as DesktopLaunchScript[]).map(({ command, state }) => ({
                  command,
                  state,
                }));
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(DesktopEnvironment.DesktopEnvironment)({
            launchScriptsPath,
            scriptWatcherPath,
            homeDirectory: folder,
          } as never),
        ),
        Layer.provide(NodeServices.layer),
      );
      const shows = (expected: Shown) =>
        Effect.map(
          until(() => JSON.stringify(shown) === JSON.stringify(expected)),
          () => assert.deepEqual(shown, expected),
        );
      return Effect.gen(function* () {
        const scripts = yield* DesktopLaunchScripts.DesktopLaunchScripts;
        yield* test({ scripts, listFile: launchScriptsPath, shows }).pipe(
          Effect.ensuring(scripts.stop),
        );
      }).pipe(Effect.provide(layer));
    },
    (folder) =>
      Effect.sync(() =>
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
      ),
  );

describe("DesktopLaunchScripts", () => {
  it.live(
    "starts the saved commands",
    () =>
      withScripts('{ "commands": ["echo one", "exit 3"] }', ({ scripts, shows }) =>
        Effect.gen(function* () {
          yield* scripts.start;

          yield* shows([
            { command: "echo one", state: "finished" },
            { command: "exit 3", state: "failed" },
          ]);
        }),
      ),
    TEST_TIMEOUT_MS,
  );

  it.live(
    "runs a script as soon as it is added, and saves an edit in its place",
    () =>
      withScripts('{ "commands": ["echo one", "exit 3"] }', ({ scripts, listFile, shows }) =>
        Effect.gen(function* () {
          yield* scripts.start;
          const [first] = yield* scripts.list;
          yield* scripts.save({ id: null, command: "echo added" });

          yield* scripts.save({ id: first!.id, command: "exit 4" });

          yield* shows([
            { command: "exit 4", state: "failed" },
            { command: "exit 3", state: "failed" },
            { command: "echo added", state: "finished" },
          ]);
          assert.deepEqual(JSON.parse(fs.readFileSync(listFile, "utf8")), {
            commands: ["exit 4", "exit 3", "echo added"],
          });
        }),
      ),
    TEST_TIMEOUT_MS,
  );

  it.live(
    "stops a script that is removed, and forgets it",
    () => {
      const stayOpen =
        "require('fs').writeFileSync('pid', '' + process.pid); setInterval(() => {}, 1e3)";
      const command = `"${process.execPath}" -e "${stayOpen}"`;
      return withScripts(JSON.stringify({ commands: [command] }), ({ scripts, listFile }) =>
        Effect.gen(function* () {
          yield* scripts.start;
          const pidFile = path.join(path.dirname(listFile), "pid");
          yield* until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "");
          const pid = Number(fs.readFileSync(pidFile, "utf8"));
          const [script] = yield* scripts.list;

          yield* scripts.remove(script!.id);

          yield* until(() => !isProcessAlive(pid));
          assert.isFalse(isProcessAlive(pid));
          assert.deepEqual(JSON.parse(fs.readFileSync(listFile, "utf8")), { commands: [] });
        }),
      );
    },
    TEST_TIMEOUT_MS,
  );

  // What is wrong with the list, and where.
  it.live.each([
    { problem: "a typing error", mistake: "," },
    { problem: "an entry that isn't a command", mistake: ", 7" },
  ])(
    "leaves a list with $problem alone, and runs it once it is repaired",
    ({ mistake }) => {
      const repaired = '{ "commands": ["echo one"] }';
      const broken = repaired.replace("]", `${mistake}]`);
      return withScripts(broken, ({ scripts, listFile, shows }) =>
        Effect.gen(function* () {
          yield* scripts.start;

          const refused = yield* Effect.flip(
            scripts.save({ id: null, command: "echo added" }),
          ).pipe(Effect.orDie);

          assert.include(refused.message, listFile);
          assert.equal(fs.readFileSync(listFile, "utf8"), broken);
          fs.writeFileSync(listFile, repaired);
          yield* scripts.list;
          yield* shows([{ command: "echo one", state: "finished" }]);
        }),
      );
    },
    TEST_TIMEOUT_MS,
  );

  it.live(
    "starts every script again after a stop, as when an update couldn't be installed",
    () =>
      withScripts('{ "commands": ["echo run>> runs"] }', ({ scripts, listFile }) =>
        Effect.gen(function* () {
          const runsFile = path.join(path.dirname(listFile), "runs");
          const runs = () =>
            fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8").split("\n").length - 1 : 0;
          yield* scripts.start;
          yield* until(() => runs() === 1);
          yield* scripts.stop;

          yield* scripts.start;

          yield* until(() => runs() === 2);
          assert.equal(runs(), 2);
        }),
      ),
    TEST_TIMEOUT_MS,
  );

  it.live(
    "starts nothing that is added while the app quits",
    () =>
      withScripts(null, ({ scripts, listFile }) =>
        Effect.gen(function* () {
          yield* scripts.start;
          yield* scripts.stop;

          yield* scripts.save({ id: null, command: "echo late> ran" });

          // Time enough for a watcher and a shell to start.
          yield* Effect.sleep(3_000);
          assert.isFalse(fs.existsSync(path.join(path.dirname(listFile), "ran")));
        }),
      ),
    TEST_TIMEOUT_MS,
  );

  it.live(
    "shows every script as failed when the process that runs them can't start",
    () =>
      withScripts(
        '{ "commands": ["echo one"] }',
        ({ scripts, shows }) =>
          Effect.gen(function* () {
            yield* scripts.start;

            yield* shows([{ command: "echo one", state: "failed" }]);
          }),
        "/no/such/watcher.cjs",
      ),
    TEST_TIMEOUT_MS,
  );

  it.live(
    "starts every script again when one is saved after that process ended",
    () =>
      withScripts(
        '{ "commands": ["echo one", "echo two"] }',
        ({ scripts, shows }) =>
          Effect.gen(function* () {
            yield* scripts.start;
            yield* shows([
              { command: "echo one", state: "failed" },
              { command: "echo two", state: "failed" },
            ]);

            const saved = yield* scripts.save({ id: null, command: "echo three" });

            assert.deepEqual(
              saved.map(({ state }) => state),
              ["starting", "starting", "starting"],
            );
            yield* shows([
              { command: "echo one", state: "failed" },
              { command: "echo two", state: "failed" },
              { command: "echo three", state: "failed" },
            ]);
          }),
        "/no/such/watcher.cjs",
      ),
    TEST_TIMEOUT_MS,
  );
});

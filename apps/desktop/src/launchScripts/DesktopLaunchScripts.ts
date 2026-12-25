/**
 * DesktopLaunchScripts: commands of the user's own that start when the app
 * opens and stop when it quits (Settings › General › Scripts at launch).
 *
 * The list lives in a file of its own and only this app's windows reach it,
 * so an agent's settings card, a paired phone or a linked computer can't add a
 * command. A process beside the app runs the commands (scriptWatcher.ts), so
 * they also stop after a crash. No script ever holds up the app: whatever goes
 * wrong shows on its row.
 */
import type { DesktopLaunchScript, DesktopLaunchScriptInput } from "@threadlines/contracts";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "../app/desktopAtomicWrite.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  type ScriptWatcher,
  type ScriptWatcherEvents,
  startScriptWatcher,
  watcherExecutable,
} from "./watcherClient.ts";

type Scripts = ReadonlyArray<DesktopLaunchScript>;

const decodeStoredList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ commands: Schema.Array(Schema.String.check(Schema.isNonEmpty())) }),
  ),
);

export class DesktopLaunchScriptsFileError extends Data.TaggedError(
  "DesktopLaunchScriptsFileError",
)<{ readonly file: string; readonly cause: { readonly message: string } }> {
  override get message() {
    return `The list of scripts in ${this.file} couldn't be read or saved: ${this.cause.message}`;
  }
}

export interface DesktopLaunchScriptsShape {
  /** Starts every saved script. Also after an update that couldn't be installed. */
  readonly start: Effect.Effect<void>;
  /** Stops every script and waits until they are gone. Safe to run again. */
  readonly stop: Effect.Effect<void>;
  readonly list: Effect.Effect<Scripts, DesktopLaunchScriptsFileError>;
  /** Adds a script, or replaces the one with this id, and starts it. */
  readonly save: (
    input: DesktopLaunchScriptInput,
  ) => Effect.Effect<Scripts, DesktopLaunchScriptsFileError>;
  /** Removes a script and stops it. */
  readonly remove: (id: string) => Effect.Effect<Scripts, DesktopLaunchScriptsFileError>;
}

export class DesktopLaunchScripts extends Context.Service<
  DesktopLaunchScripts,
  DesktopLaunchScriptsShape
>()("threadlines/desktop/LaunchScripts") {}

const makeScript = (id: string, command: string): DesktopLaunchScript => ({
  id,
  command,
  state: "starting",
  exitCode: null,
  output: "",
});

const makeNewScript = (command: string) =>
  Effect.map(randomUUIDv4, (id) => makeScript(id, command));

const failed = (script: DesktopLaunchScript, output: string): DesktopLaunchScript => ({
  ...script,
  state: "failed",
  exitCode: null,
  output,
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const listFile = environment.launchScriptsPath;
  const lock = yield* Semaphore.make(1);
  // Null until the file has been read.
  let scripts: Scripts | null = null;
  let watcher: ScriptWatcher | null = null;
  // Between `start` and `stop`: the only time a script may run.
  let active = false;

  const announce = Effect.suspend(() =>
    electronWindow.sendAll(IpcChannels.LAUNCH_SCRIPTS_CHANGED_CHANNEL, scripts ?? []),
  );

  const update = (change: (script: DesktopLaunchScript) => DesktopLaunchScript) => {
    // Being stopped is no news about a script.
    if (!active) return;
    scripts = (scripts ?? []).map(change);
    runFork(announce);
  };

  const onReport: ScriptWatcherEvents["onReport"] = (report) =>
    update((script) =>
      script.id !== report.id
        ? script
        : report.state === "running"
          ? { ...script, state: "running" }
          : { ...script, state: report.state, exitCode: report.exitCode, output: report.output },
    );

  const onLost = (reason: string) => {
    watcher = null;
    update((script) =>
      script.state === "starting" || script.state === "running" ? failed(script, reason) : script,
    );
  };

  /** Has the watcher run exactly the listed scripts, starting it for the first one. */
  const runListed = () => {
    if (!active || scripts === null || (scripts.length === 0 && watcher === null)) return;
    // A new watcher starts them all, whatever became of them under the last one.
    if (watcher === null) scripts = scripts.map(({ id, command }) => makeScript(id, command));
    try {
      watcher ??= startScriptWatcher({
        executable: watcherExecutable(process.env, process.execPath),
        entryPath: environment.scriptWatcherPath,
        listFile,
        cwd: environment.homeDirectory,
        env: process.env,
        onReport,
        onLost,
      });
      watcher.send(scripts.map(({ id, command }) => ({ id, command })));
    } catch (error) {
      onLost(error instanceof Error ? error.message : String(error));
    }
  };

  const load = Effect.gen(function* () {
    if (scripts !== null) return scripts;
    const stored = yield* fileSystem.readFileString(listFile).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    // A list that can't be understood is an error, so that no save replaces it.
    const { commands } = stored === "" ? { commands: [] } : yield* decodeStoredList(stored);
    scripts = yield* Effect.forEach(commands, makeNewScript);
    // Here, so that a list that couldn't be read when the app opened still runs.
    runListed();
    return scripts;
  }).pipe(Effect.mapError((cause) => new DesktopLaunchScriptsFileError({ file: listFile, cause })));

  const change = (edit: (current: Scripts) => Scripts) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const commands = edit(yield* load).map(({ command }) => command);
        yield* writeFileStringAtomically({
          fileSystem,
          path,
          filePath: listFile,
          contents: `${JSON.stringify({ commands }, null, 2)}\n`,
        }).pipe(
          Effect.mapError((cause) => new DesktopLaunchScriptsFileError({ file: listFile, cause })),
        );
        // Again from what is listed now: a report can have arrived during the write.
        scripts = edit(scripts ?? []);
        runListed();
        yield* announce;
        return scripts;
      }),
    );

  return DesktopLaunchScripts.of({
    start: Effect.gen(function* () {
      active = true;
      if (scripts === null) {
        yield* lock.withPermits(1)(load);
        return;
      }
      runListed();
      yield* announce;
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("launch scripts could not be read", cause)),
      Effect.withSpan("desktop.launchScripts.start"),
    ),
    stop: Effect.promise(async () => {
      active = false;
      const stopped = watcher?.stop();
      watcher = null;
      await stopped;
    }).pipe(Effect.withSpan("desktop.launchScripts.stop")),
    list: lock.withPermits(1)(load),
    save: ({ id, command }) =>
      Effect.flatMap(makeNewScript(command), (saved) =>
        change((current) =>
          current.some((script) => script.id === id)
            ? current.map((script) => (script.id === id ? saved : script))
            : [...current, saved],
        ),
      ),
    remove: (id) => change((current) => current.filter((script) => script.id !== id)),
  });
});

export const layer = Layer.effect(DesktopLaunchScripts, make);

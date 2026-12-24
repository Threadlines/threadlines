/**
 * Notices changes to a config file made by the app, an editor or another program.
 *
 * @module watchConfigFile
 */
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

const RETRY_DELAY = Duration.seconds(1);

/** Runs `onChange` each time `filePath` is edited, replaced, created or removed, until interrupted. */
export const watchConfigFile = Effect.fnUntraced(function* <R>(
  filePath: string,
  onChange: Effect.Effect<void, never, R>,
  platform: NodeJS.Platform = process.platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(filePath);
  const resolvedPath = path.resolve(filePath);

  // The state directory also holds state.sqlite. When a directory is watched on
  // Windows, libuv looks up the long name of every changed file on the event
  // loop, and for state.sqlite that lookup waits until any flush of it ends. A
  // WAL checkpoint on a busy disk then froze the server for seconds. Watching
  // the file only compares names, and still follows a replaced file there.
  // Elsewhere a file watch is lost with the replaced file, so the directory it is.
  const watchesFile = platform === "win32";
  // Set once a watch has ended or its file was missing, when a change can go unseen.
  let mayHaveMissedChange = false;

  const watchUntilItEnds = Effect.gen(function* () {
    // A file watch can't start before its file exists.
    if (watchesFile && !(yield* fs.exists(filePath))) {
      // The last watch may have ended before it could report the removal.
      if (mayHaveMissedChange) yield* onChange;
      mayHaveMissedChange = true;
      while (!(yield* fs.exists(filePath))) yield* Effect.sleep(RETRY_DELAY);
    }

    // Reported only once the watch is attached, so no edit falls in between.
    const attached = yield* Deferred.make<void>();
    const missedChange = mayHaveMissedChange
      ? Stream.fromEffect(Deferred.await(attached))
      : Stream.empty;
    const changes = fs
      .watch(watchesFile ? filePath : directory, {
        onReady: () => Deferred.doneUnsafe(attached, Effect.void),
      })
      .pipe(Stream.filter((event) => path.resolve(directory, event.path) === resolvedPath));

    // Debounce watch events so the file is fully written before we read it.
    // Editors emit multiple events per save (truncate, write, rename) and
    // `fs.watch` can fire before the content has been flushed to disk.
    yield* Stream.merge(changes, missedChange).pipe(
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => onChange),
    );
  });

  while (true) {
    yield* watchUntilItEnds.pipe(Effect.ignoreCause({ log: true }));
    // A transient Windows EPERM ends the watch, so it starts again.
    mayHaveMissedChange = true;
    yield* Effect.sleep(RETRY_DELAY);
  }
});

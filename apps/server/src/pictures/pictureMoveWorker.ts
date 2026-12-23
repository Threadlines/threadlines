// @effect-diagnostics nodeBuiltinImport:off - forks the worker child process
/**
 * The process that writes old pictures to files (pictureMoveWalk.ts), and the
 * server's end of it. It sends one changed row and waits until the server has
 * dealt with it, so the server never has more than one to do.
 */
import * as childProcess from "node:child_process";
import * as NodeOs from "node:os";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

import { makeRuntimeSqliteLayer } from "../persistence/Layers/Sqlite.ts";
import { HELPER_CWD } from "../preview/processCwd.ts";
import { PictureWalkFailed, walkOldPictures, type PictureRowChange } from "./pictureMoveWalk.ts";

export interface PictureWalkRequest {
  readonly dbPath: string;
  readonly attachmentsDir: string;
}

type FromWorker =
  | { readonly type: "change"; readonly change: PictureRowChange }
  | { readonly type: "end" }
  | {
      readonly type: "failed";
      readonly kind: PictureWalkFailed["kind"];
      readonly detail: string;
    };
type ToWorker =
  | { readonly type: "start"; readonly request: PictureWalkRequest }
  | { readonly type: "next" };

/** Goes over the old rows, with what to do about each one. */
export type WalkPictures = (
  request: PictureWalkRequest,
  offer: (change: PictureRowChange) => Effect.Effect<void, PictureWalkFailed>,
) => Effect.Effect<void, PictureWalkFailed>;

/** In this process, over a connection of its own that only reads. */
export const walkPicturesHere: WalkPictures = ({ dbPath, attachmentsDir }, offer) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* walkOldPictures({ attachmentsDir, offer });
  }).pipe(
    Effect.provide(makeRuntimeSqliteLayer({ filename: dbPath, readonly: true })),
    Effect.mapError((error) =>
      error instanceof PictureWalkFailed
        ? error
        : new PictureWalkFailed({ kind: "other", detail: String(error) }),
    ),
  );

/** The other end. */
export function runPictureMoveWorker(): void {
  let next: (() => void) | null = null;
  const send = (message: FromWorker) => process.send?.(message);
  const offer = (change: PictureRowChange) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          next = resolve;
          send({ type: "change", change });
        }),
    );
  process.on("message", (message: ToWorker) => {
    if (message.type === "next") {
      next?.();
      return;
    }
    void Effect.runPromiseExit(walkPicturesHere(message.request, offer)).then((exit) => {
      if (Exit.isSuccess(exit)) return send({ type: "end" });
      const error = Cause.squash(exit.cause);
      return send(
        error instanceof PictureWalkFailed
          ? { type: "failed", kind: error.kind, detail: error.detail }
          : { type: "failed", kind: "other", detail: String(error) },
      );
    });
  });
  // The server left. The next start takes it up again.
  process.on("disconnect", () => process.exit(0));
}

export const walkPicturesInWorker: WalkPictures = (request, offer) =>
  Effect.scoped(
    Effect.gen(function* () {
      const messages = yield* Queue.unbounded<FromWorker>();
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => start(messages)),
        // It exits when it sees this, whatever it was writing: a half-written
        // file has a temporary name, and the sweep removes it.
        (child) =>
          Effect.sync(() => {
            if (child.connected) child.disconnect();
          }),
      );
      const send = (message: ToWorker) =>
        Effect.sync(() => {
          // Once the channel is closed the process has ended, which is reported.
          if (child.connected) child.send(message, () => undefined);
        });
      yield* send({ type: "start", request });
      for (;;) {
        const message = yield* Queue.take(messages);
        if (message.type === "end") return;
        if (message.type === "failed") return yield* new PictureWalkFailed(message);
        yield* offer(message.change);
        yield* send({ type: "next" });
      }
    }),
  );

function start(messages: Queue.Queue<FromWorker>): childProcess.ChildProcess {
  const child = childProcess.fork(process.argv[1] ?? "", ["picture-move-worker"], {
    cwd: HELPER_CWD,
    execPath: process.execPath,
    execArgv: [],
    env: {
      ...process.env,
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  const lost = (detail: string) =>
    Queue.offerUnsafe(messages, { type: "failed", kind: "other", detail });
  child.on("error", (cause) => lost(String(cause)));
  child.on("exit", (code) => lost(`The process ended with ${code}.`));
  child.on("message", (message) => Queue.offerUnsafe(messages, message as FromWorker));
  if (child.pid !== undefined) {
    try {
      NodeOs.setPriority(child.pid, NodeOs.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // It only runs at the usual priority then.
    }
  }
  return child;
}

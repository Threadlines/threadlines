// @effect-diagnostics nodeBuiltinImport:off
/**
 * Sets folders aside and deletes them, keeping a note of each until it is
 * gone, so that a restart partway can finish the job.
 */
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readMountPoints } from "../vcs/removeFolderTree.ts";
import { HOLDING_PREFIX, setAside } from "./removeFolder.ts";
import type { RemoveFolder } from "./removeWorker.ts";

const Note = Schema.Struct({
  version: Schema.Literal(1),
  /** Where it was, to put it back when it turned out to hold a file. */
  original: Schema.String,
  holding: Schema.String,
  dev: Schema.String,
  ino: Schema.String,
  onlyLinks: Schema.Boolean,
});
const decodeNote = Schema.decodeUnknownEffect(Schema.fromJsonString(Note));

export type FolderCleared = "cleared" | "partly" | "missing" | "in-use" | "not-safe";

export interface FolderClearing {
  /** Deletes `root/name`. `onlyLinks` leaves a folder alone that holds any file. */
  readonly clear: (input: {
    readonly root: string;
    readonly name: string;
    readonly onlyLinks?: boolean;
  }) => Effect.Effect<FolderCleared>;
  /** Finishes what an earlier run of the server left half done. */
  readonly recover: Effect.Effect<void>;
}

export const makeFolderClearing = (deps: {
  readonly notesDir: string;
  /** Folders that must never go, nor any folder around them. Null when they can't be read. */
  readonly keep: Effect.Effect<ReadonlyArray<string> | null>;
  readonly remove: RemoveFolder;
  readonly readMounts?: () => Promise<ReadonlyArray<string>>;
}): FolderClearing => {
  const forget = (note: string) =>
    Effect.promise(() => NodeFs.rm(note, { force: true }).catch(() => undefined));

  const isThere = (target: string) =>
    NodeFs.lstat(target).then(
      () => true,
      (cause: { code?: string }) => cause.code !== "ENOENT",
    );

  /** Forgets the folder once it is back. Until then the note is all that finds it again. */
  const putBack = (holding: string, original: string, note: string) =>
    Effect.promise(async () => {
      if (!(await isThere(original))) {
        await NodeFs.rename(holding, original).catch(() => undefined);
      }
      return isThere(holding);
    }).pipe(
      Effect.flatMap((stranded) =>
        stranded
          ? Effect.logWarning("storage.folder-not-put-back", { holding, original })
          : forget(note),
      ),
    );

  const clear: FolderClearing["clear"] = (input) =>
    Effect.gen(function* () {
      const keep = yield* deps.keep;
      const mounts = yield* Effect.promise(() =>
        (deps.readMounts ?? readMountPoints)().catch(() => null),
      );
      if (keep === null || mounts === null) return "not-safe" as const;
      const note = NodePath.join(deps.notesDir, `${randomUUID()}.json`);
      const onlyLinks = input.onlyLinks === true;
      const original = NodePath.join(input.root, input.name);
      const aside = yield* Effect.promise(() =>
        setAside({
          root: input.root,
          name: input.name,
          keep,
          mounts,
          record: async (holding, identity) => {
            await NodeFs.mkdir(deps.notesDir, { recursive: true, mode: 0o700 });
            await NodeFs.writeFile(
              note,
              JSON.stringify({ version: 1, original, holding, ...identity, onlyLinks }),
              { mode: 0o600, flush: true },
            );
          },
        }).catch(() => ({ ok: false, reason: "not-safe" }) as const),
      );
      if (!aside.ok) {
        yield* forget(note);
        return aside.reason;
      }
      const result = yield* deps.remove({
        target: aside.holding,
        identity: aside.identity,
        onlyLinks,
      });
      // What would not go is tried again at the next start.
      if (result.left > 0) {
        if (!onlyLinks) return "partly" as const;
        yield* putBack(aside.holding, original, note);
        return "not-safe" as const;
      }
      yield* forget(note);
      return "cleared" as const;
    }).pipe(Effect.uninterruptible);

  const recover = Effect.gen(function* () {
    const names = yield* Effect.promise(() =>
      NodeFs.readdir(deps.notesDir).catch(() => [] as string[]),
    );
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = NodePath.join(deps.notesDir, name);
      const note = yield* Effect.promise(() => NodeFs.readFile(file, "utf8").catch(() => "")).pipe(
        Effect.flatMap(decodeNote),
        Effect.orElseSucceed(() => null),
      );
      if (note === null || !NodePath.basename(note.holding).startsWith(HOLDING_PREFIX)) {
        yield* forget(file);
        continue;
      }
      // The identity is checked again before anything goes.
      const result = yield* deps.remove({
        target: note.holding,
        identity: { dev: note.dev, ino: note.ino },
        onlyLinks: note.onlyLinks,
      });
      if (result.left === 0) yield* forget(file);
      else if (note.onlyLinks) yield* putBack(note.holding, note.original, file);
    }
  });

  return { clear, recover };
};

// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { GitCommandError } from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NODE_PACKAGE_MARKERS, type PackageRoot } from "./clearableFolders.ts";
import { makeClearedWorktrees, renameFolder } from "./clearedWorktrees.ts";
import {
  isSameFolderIdentity,
  readWorktreeFolderIdentity,
  readWorktreeOriginMarker,
} from "./worktreeRoots.ts";

export interface StoredWorktreeOwner {
  readonly threadId: string;
  readonly branch: string;
  readonly setupHash: string | null;
}

export interface RestoredWorktree {
  readonly setupHash: string | null;
  /** Installed packages were removed with the folder, so they need installing again. */
  readonly clearedPackages: boolean;
}

/** For a checkout that ran the project's setup script before it was edited. No command hashes to it. */
export const SETUP_CHANGED = "changed";

export function setupHash(command: string | undefined) {
  return command ? createHash("sha256").update(command).digest("hex") : null;
}

export interface RestoreStoredWorktreeInput {
  readonly cwd: string;
  readonly path: string;
  readonly threadId: string;
  readonly branch: string | null;
}

const RecordSchema = Schema.Struct({
  threadId: Schema.String,
  branch: Schema.String,
  setupHash: Schema.NullOr(Schema.String),
  cwd: Schema.String,
  path: Schema.String,
  parent: Schema.String,
  sha: Schema.String,
  ref: Schema.String,
  copyWorktreeInclude: Schema.Boolean,
  folderIdentity: Schema.String,
  // Records from before cleanup could remove these don't have it.
  clearedPackages: Schema.optionalKey(Schema.Boolean),
  /** Where those packages were, to see when they are back. */
  packageRoots: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, markers: Schema.Array(Schema.String) })),
  ),
  /** When deleting began. From then on the original folder can be missing packages. */
  removingAtMs: Schema.optionalKey(Schema.Number),
});

const decodeRecord = Schema.decodeUnknownSync(RecordSchema);
type Stored = typeof RecordSchema.Type;
type Git = (
  operation: string,
  cwd: string,
  args: readonly string[],
  allowNonZeroExit?: boolean,
) => Effect.Effect<string, GitCommandError>;

const operation = "GitVcsDriver.storedWorktree";
const failure = (cwd: string, detail: string) =>
  new GitCommandError({ operation, command: "git worktree", cwd, detail });

const io = <T>(cwd: string, run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => failure(cwd, String(cause)) });

const absent = (cause: unknown) => (cause as NodeJS.ErrnoException)?.code === "ENOENT";

// Only this server's state can authorize automatic restoration. A fetched ref
// or a file in a checkout must never be able to choose the destination.
export function makeStoredWorktrees(stateDir: string, git: Git) {
  const cleared = makeClearedWorktrees(stateDir);
  const directory = path.join(stateDir, "stored-worktrees");
  const file = (target: string) =>
    path.join(
      directory,
      createHash("sha256").update(normalizeFilesystemPathForComparison(target)).digest("hex") +
        ".json",
    );
  const readFile = (filename: string) =>
    io(filename, async () => {
      const raw = await fs.readFile(filename, "utf8").catch((cause) => {
        if (absent(cause)) return null;
        throw cause;
      });
      if (raw === null) return null;
      const record = decodeRecord(JSON.parse(raw));
      if (
        file(record.path) !== filename ||
        !/^refs\/threadlines\/stored-worktrees\/[a-f0-9-]{36}$/u.test(record.ref) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(record.sha)
      )
        throw new Error("Invalid stored worktree record.");
      return record;
    });
  const read = (target: string) =>
    readFile(file(target)).pipe(Effect.map((record) => (record?.path === target ? record : null)));
  const forget = (record: Stored) =>
    io(record.path, () => fs.unlink(file(record.path))).pipe(
      Effect.andThen(git(operation, record.cwd, ["update-ref", "-d", record.ref, record.sha])),
      Effect.ignoreCause({ log: true }),
    );
  const head = (target: string) =>
    git(operation, target, ["rev-parse", "--verify", "HEAD"]).pipe(Effect.map((s) => s.trim()));
  const check = (record: Stored) =>
    Effect.gen(function* () {
      const [sha, branch] = yield* Effect.all([
        head(record.path),
        git(operation, record.path, ["symbolic-ref", "HEAD"]),
      ]);
      if (sha !== record.sha || branch.trim() !== "refs/heads/" + record.branch) {
        return yield* failure(
          record.path,
          "The worktree branch changed. Check the checkout before continuing.",
        );
      }
    });
  /** So every turn hears about it until the packages are back. */
  const notePackagesMissing = (record: Stored, sinceMs: number) =>
    record.clearedPackages !== true
      ? Effect.void
      : Effect.tryPromise(async () => {
          const roots: ReadonlyArray<PackageRoot> =
            record.packageRoots ??
            (await fs.access(path.join(record.path, "package.json")).then(
              () => [{ path: "node_modules", markers: NODE_PACKAGE_MARKERS }],
              () => [],
            ));
          await cleared.markMissing({
            path: record.path,
            roots,
            setupHash: record.setupHash,
            sinceMs,
          });
        }).pipe(Effect.ignoreCause({ log: true }));
  const store = (
    cwd: string,
    target: string,
    owner: StoredWorktreeOwner,
    packages: { readonly present: boolean; readonly roots: ReadonlyArray<PackageRoot> },
    /** Runs what it is given right before it deletes anything. */
    remove: (
      deleting: Effect.Effect<void, GitCommandError>,
    ) => Effect.Effect<void, GitCommandError>,
  ) =>
    Effect.gen(function* () {
      // Cleared in place earlier, and never installed again since.
      const missing = yield* io(target, () => cleared.missingPackages(target));
      const marker = yield* readWorktreeOriginMarker(target);
      const identity = yield* Effect.promise(() => readWorktreeFolderIdentity(target));
      if (
        !marker ||
        !identity ||
        !isSameFolderIdentity(marker.folderIdentity, identity) ||
        (yield* io(target, () => fs.realpath(target))) !== target ||
        (yield* read(target)) !== null
      ) {
        return yield* failure(cwd, "Worktree identity could not be verified.");
      }
      const record: Stored = {
        cwd,
        path: target,
        threadId: owner.threadId,
        branch: owner.branch,
        // The script this checkout ran is the one from before that clear.
        setupHash: missing === null ? owner.setupHash : missing.setupRan ? missing.setupHash : null,
        folderIdentity: identity,
        copyWorktreeInclude: marker.copyWorktreeInclude,
        parent: yield* io(target, () => fs.realpath(path.dirname(target))),
        sha: yield* head(target),
        ref: "refs/threadlines/stored-worktrees/" + randomUUID(),
        clearedPackages: packages.present || missing !== null,
        packageRoots: [
          ...packages.roots,
          ...(missing?.roots ?? []).filter(
            (root) => !packages.roots.some((present) => present.path === root.path),
          ),
        ],
      };
      yield* check(record);
      // Pin the exact commit even if a squash merge or later branch deletion
      // would otherwise make it unreachable. Publish the record before removal.
      yield* git(operation, cwd, ["update-ref", record.ref, record.sha, ""]);
      yield* io(target, async () => {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(file(target), JSON.stringify(record), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
      }).pipe(
        Effect.onError(() =>
          git(operation, cwd, ["update-ref", "-d", record.ref, record.sha]).pipe(Effect.ignore),
        ),
      );
      let removingAtMs: number | null = null;
      const deleting = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const next = `${file(target)}.${randomUUID()}.tmp`;
        yield* io(target, async () => {
          await fs.writeFile(next, JSON.stringify({ ...record, removingAtMs: at }), {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
          await renameFolder(next, file(target));
        });
        removingAtMs = at;
      });
      yield* remove(record.clearedPackages ? deleting : Effect.void).pipe(
        Effect.tap(() => Effect.promise(() => cleared.packagesBack(target).catch(() => undefined))),
        Effect.onError(() =>
          Effect.gen(function* () {
            // A failed removal can still have lost the folder. Keep recovery in
            // that case, and if the original checkout cannot be verified.
            if (
              (yield* Effect.promise(() => readWorktreeFolderIdentity(target))) === identity &&
              isSameFolderIdentity(
                (yield* readWorktreeOriginMarker(target))?.folderIdentity,
                identity,
              )
            ) {
              if (removingAtMs !== null) yield* notePackagesMissing(record, removingAtMs);
              yield* forget(record);
            }
          }),
        ),
      );
    });
  const restore = (
    input: RestoreStoredWorktreeInput,
    create: (record: Stored, recreateBranch: boolean) => Effect.Effect<unknown, GitCommandError>,
  ) =>
    Effect.gen(function* () {
      const record = yield* read(input.path);
      if (!record) return null;
      if (
        input.cwd !== record.cwd ||
        input.threadId !== record.threadId ||
        input.branch !== record.branch ||
        (yield* io(input.path, () => fs.realpath(path.dirname(input.path)))) !== record.parent
      ) {
        return yield* failure(
          input.cwd,
          "The project or checkout changed. Check your worktree before resuming.",
        );
      }
      const saved = yield* git(operation, input.cwd, ["rev-parse", "--verify", record.ref]);
      if (saved.trim() !== record.sha)
        return yield* failure(input.cwd, "The recovery commit changed.");
      const exists = yield* io(input.path, async () =>
        fs.lstat(input.path).then(
          () => true,
          (cause) => {
            if (absent(cause)) return false;
            throw cause;
          },
        ),
      );
      // A restart may find the original checkout intact if it interrupted
      // storage between publishing the record and asking git to remove it.
      if (
        exists &&
        isSameFolderIdentity(
          record.folderIdentity,
          yield* Effect.promise(() => readWorktreeFolderIdentity(input.path)),
        ) &&
        isSameFolderIdentity(
          record.folderIdentity,
          (yield* readWorktreeOriginMarker(input.path))?.folderIdentity,
        )
      ) {
        if (record.clearedPackages !== true || record.removingAtMs === undefined) {
          yield* forget(record);
          return null;
        }
        // Packages go first, so they can be gone from a folder git still has.
        yield* notePackagesMissing(record, record.removingAtMs);
        yield* forget(record);
        return { setupHash: record.setupHash, clearedPackages: true } satisfies RestoredWorktree;
      }
      if (exists) {
        return yield* failure(
          input.cwd,
          "The saved worktree path is occupied. Choose another checkout.",
        );
      }
      const current = (yield* git(
        operation,
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "refs/heads/" + record.branch],
        true,
      )).trim();
      if (current && current !== record.sha)
        return yield* failure(
          input.cwd,
          "The saved branch has moved. Choose a checkout to continue.",
        );
      yield* create(record, !current);
      yield* check(record);
      yield* notePackagesMissing(record, yield* Clock.currentTimeMillis);
      yield* forget(record);
      return {
        setupHash: record.setupHash,
        clearedPackages: record.clearedPackages === true,
      } satisfies RestoredWorktree;
    });
  let cursor = 0;
  // Deleting a thread or switching checkouts leaves no send to release its pin.
  // Keep the pin if we cannot prove that a local branch still owns the commit.
  const releaseUnused = (inUse: (target: string) => Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      const names = yield* io(directory, async () =>
        (await fs.readdir(directory)).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)).sort(),
      ).pipe(Effect.orElseSucceed(() => []));
      if (!names.length) return;
      cursor %= names.length;
      const batch = names.slice(cursor, cursor + 24);
      cursor += batch.length;
      for (const name of batch) {
        yield* Effect.gen(function* () {
          const record = yield* readFile(path.join(directory, name));
          if (!record || (yield* inUse(record.path))) return;
          const tip = yield* git(operation, record.cwd, [
            "rev-parse",
            "--verify",
            "refs/heads/" + record.branch,
          ]);
          if (tip.trim() === record.sha) yield* forget(record);
        }).pipe(Effect.ignore);
      }
    });
  return {
    store,
    restore,
    releaseUnused,
    owner: (target: string) =>
      read(target).pipe(
        Effect.map((record) => record?.threadId ?? null),
        Effect.orElseSucceed(() => null),
      ),
  };
}

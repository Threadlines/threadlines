// @effect-diagnostics nodeBuiltinImport:off
/**
 * pnpm's package store. On Windows and most of Linux, worktrees hard-link into
 * it, so `pnpm store prune` can tell what nothing uses. On the Mac they are
 * APFS clones, which look unused to pnpm: pruning would empty the store, so it
 * is only shown there.
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";

import type { ProcessRow } from "../../diagnostics/ProcessDiagnostics.ts";
import { busyTool, PNPM } from "../toolProcesses.ts";
import {
  type ClearOutcome,
  failedOutcome,
  localAppData,
  NOTHING,
  skipped,
  type SourceItem,
  type SourceLine,
  type StorageHost,
  type StorageSource,
} from "./source.ts";
import type { RunTool } from "./tools.ts";

const ITEM = "pnpm-store";
const HELD = "pnpm-store:held";
const UNUSED = "pnpm-store:unused";
/** btrfs, XFS, bcachefs and ZFS clone files as APFS does. */
const CLONING_FILE_SYSTEMS = new Set([0x9123683e, 0x58465342, 0xca451a4e, 0x2fc12fc1]);
const WORTH_A_LINE = 10_000_000;

function storeRoots(host: StorageHost): string[] {
  const pnpmHome = host.env.PNPM_HOME ? [NodePath.join(host.env.PNPM_HOME, "store")] : [];
  if (host.platform === "win32") {
    return [...pnpmHome, NodePath.join(localAppData(host), "pnpm", "store")];
  }
  if (host.platform === "darwin") {
    return [...pnpmHome, NodePath.join(host.home, "Library", "pnpm", "store")];
  }
  const data = host.env.XDG_DATA_HOME || NodePath.join(host.home, ".local", "share");
  return [...pnpmHome, NodePath.join(data, "pnpm", "store")];
}

const realpath = (target: string) => NodeFs.realpath(target).catch(() => null);

export function pnpmStoreSource(deps: {
  readonly host: StorageHost;
  readonly run: RunTool;
  readonly processes: Effect.Effect<ReadonlyArray<
    Pick<ProcessRow, "pid" | "ppid" | "command">
  > | null>;
}): StorageSource {
  const find = Effect.promise(async () => {
    for (const root of storeRoots(deps.host)) {
      const stat = await NodeFs.stat(root).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const clones =
        deps.host.platform === "darwin" ||
        (deps.host.platform === "linux" &&
          CLONING_FILE_SYSTEMS.has((await NodeFs.statfs(root).catch(() => null))?.type ?? 0));
      return { root, clones };
    }
    return null;
  });

  const prune = (root: string, unused: number | null) =>
    Effect.gen(function* () {
      const rows = yield* deps.processes;
      if (rows === null) return skipped("Could not check whether pnpm is running. Try again.");
      if (busyTool(rows, [PNPM])) return skipped("pnpm is running. Try again once it stops.");
      // Pruning some other store would free nothing that the page counted.
      const reported = yield* deps.run("pnpm", ["store", "path"], { cwd: deps.host.home });
      if (!reported?.ok) return skipped("Could not run pnpm, which has to clear its own store.");
      const [store, measured] = yield* Effect.promise(() =>
        Promise.all([realpath(reported.stdout.trim()), realpath(root)]),
      );
      if (
        store === null ||
        measured === null ||
        !areFilesystemPathsEqual(NodePath.dirname(store), measured)
      ) {
        return skipped("pnpm uses a different store now. Scan again.");
      }
      const pruned = yield* deps.run("pnpm", ["store", "prune"], {
        cwd: deps.host.home,
        timeout: "30 minutes",
      });
      if (!pruned?.ok)
        return failedOutcome(
          "pnpm could not clear its store. Try running pnpm store prune yourself.",
        );
      return { status: "done", freedBytes: unused } satisfies ClearOutcome;
    });

  return {
    id: ITEM,
    collect: find.pipe(
      Effect.map((found) => {
        if (found === null) return NOTHING;
        const { root, clones } = found;
        return {
          requests: [
            { key: HELD, path: root, count: "allocated" as const },
            // What only the store still links to is what a prune removes.
            ...(clones ? [] : [{ key: UNUSED, path: root, count: "freed" as const }]),
          ],
          describe: (sizes) => {
            const held = sizes.get(HELD);
            const unused = clones ? null : (sizes.get(UNUSED)?.bytes ?? null);
            if (!held || held.missing) return { lines: [], items: [] };
            const lines: SourceLine[] = [];
            const items: SourceItem[] = [];
            const used =
              held.bytes === null || unused === null
                ? held.bytes
                : Math.max(0, held.bytes - unused);
            lines.push({
              id: HELD,
              category: "caches",
              title: clones ? "pnpm store" : "pnpm packages your projects use",
              bytes: used,
              path: root,
              ...(used === null
                ? { note: "Could not read" }
                : clones
                  ? {
                      note: "Your worktrees share these files, so clearing them would free little.",
                    }
                  : {}),
            });
            if (unused !== null && unused >= WORTH_A_LINE) {
              lines.push({
                id: UNUSED,
                category: "caches",
                title: "pnpm packages nothing uses",
                bytes: unused,
                path: root,
              });
              items.push({
                item: {
                  id: ITEM,
                  group: "safe",
                  title: "pnpm packages nothing uses",
                  detail:
                    "No project on this drive uses them. pnpm downloads them again if one does.",
                  bytes: unused,
                  parts: [],
                },
                lineIds: [UNUSED],
              });
            }
            return { lines, items };
          },
          clear: ({ itemId, sizes }) =>
            itemId === ITEM && !clones ? prune(root, sizes.get(UNUSED)?.bytes ?? null) : null,
        };
      }),
    ),
  };
}

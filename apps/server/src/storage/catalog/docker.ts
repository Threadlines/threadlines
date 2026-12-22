// @effect-diagnostics nodeBuiltinImport:off
/**
 * Docker: images no container uses, and build cache. Never volumes, which hold
 * databases, nor stopped containers, which can hold the only copy of a file.
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { StoragePart } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type ClearOutcome,
  failedOutcome,
  formatBytes,
  localAppData,
  NOTHING,
  skipped,
  type SourceItem,
  type SourceLine,
  type StorageHost,
  type StorageSource,
  sumBytes,
} from "./source.ts";
import type { AskPowerShell } from "./recycleBin.ts";
import type { RunTool } from "./tools.ts";

const LINE = "docker";
// Two rows, so that a click on Start can never turn into a clear because Docker
// came up in the meantime.
const START = "docker:start";
const CLEAR = "docker:clear";
const DISK = "docker:disk";

const DiskUsage = Schema.Struct({
  Type: Schema.String,
  Size: Schema.String,
  Reclaimable: Schema.String,
});
const decodeDiskUsage = Schema.decodeUnknownOption(Schema.fromJsonString(DiskUsage));

const UNITS: Readonly<Record<string, number>> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
};

/** "12.3GB (80%)", as Docker prints sizes. */
export function parseDockerSize(text: string): number | null {
  const match = /^\s*([\d.]+)\s*([kKMGT]?i?B)\b/u.exec(text);
  const unit = match ? UNITS[match[2]!.toUpperCase()] : undefined;
  const value = match ? Number(match[1]) : Number.NaN;
  return unit === undefined || !Number.isFinite(value) ? null : Math.round(value * unit);
}

interface Usage {
  /** Images, containers, volumes and build cache together. */
  readonly total: number | null;
  readonly images: number | null;
  readonly buildCache: number | null;
}

export function parseDockerUsage(output: string): Usage | null {
  const rows = output.split("\n").flatMap((line) => {
    const row = line.trim() ? decodeDiskUsage(line.trim()) : null;
    return row && row._tag === "Some" ? [row.value] : [];
  });
  if (rows.length === 0) return null;
  const reclaimable = (type: string) => {
    const row = rows.find((candidate) => candidate.Type === type);
    return row ? parseDockerSize(row.Reclaimable) : null;
  };
  return {
    total: sumBytes(rows.map((row) => parseDockerSize(row.Size))),
    images: reclaimable("Images"),
    buildCache: reclaimable("Build Cache"),
  };
}

/** "Total reclaimed space: 1.2GB", or "Total:  1.2GB" from the builder. */
export const parseReclaimed = (output: string) => {
  const match = /^Total(?: reclaimed space)?:\s*(.+)$/mu.exec(output);
  return match ? parseDockerSize(match[1]!) : null;
};

const exists = (target: string) =>
  NodeFs.access(target).then(
    () => true,
    () => false,
  );

/** Where Docker's own Linux system is registered, "...\\Docker\\wsl\\main". Its disk is beside that. */
const WSL_FOLDER_SCRIPT =
  "& { Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' -ErrorAction SilentlyContinue | Get-ItemProperty | Where-Object { $_.DistributionName -eq 'docker-desktop' } | ForEach-Object { [string]$_.BasePath } }";

export function dockerSource(deps: {
  readonly host: StorageHost;
  readonly run: RunTool;
  readonly ask: AskPowerShell;
}): StorageSource {
  const { host, run, ask } = deps;
  /** Docker Desktop, installed for everyone or, on Windows, for this user alone. */
  const installs =
    host.platform === "darwin"
      ? [
          {
            app: "/Applications/Docker.app",
            program: "/Applications/Docker.app/Contents/Resources/bin/docker",
          },
        ]
      : host.platform === "win32"
        ? [
            NodePath.win32.join(host.env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker"),
            NodePath.join(localAppData(host), "Programs", "DockerDesktop"),
          ].map((folder) => ({
            app: NodePath.join(folder, "Docker Desktop.exe"),
            program: NodePath.join(folder, "resources", "bin", "docker.exe"),
          }))
        : [];
  const programs = ["docker", ...installs.map((install) => install.program)];
  const findApp = Effect.promise(async () => {
    for (const { app } of installs) if (await exists(app)) return app;
    return null;
  });

  /** The program, if it talks to this computer. A remote one's images are not on this disk. */
  const locate = Effect.gen(function* () {
    if (host.env.DOCKER_HOST && !/^(?:unix|npipe):/u.test(host.env.DOCKER_HOST)) return null;
    for (const program of programs) {
      const context = yield* run(program, [
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
      ]);
      if (!context?.ok) continue;
      return /^(?:unix|npipe):/u.test(context.stdout.trim()) ? program : null;
    }
    return null;
  });

  /** The folder with Docker's disk files on Windows. */
  const findDisk = Effect.gen(function* () {
    if (host.platform !== "win32") return null;
    const answer = yield* ask(WSL_FOLDER_SCRIPT, 10_000);
    const registered = answer?.trim().replace(/^\\\\\?\\/u, "") ?? "";
    const folders = [
      ...(/\\wsl\\(?:main|distro)$/iu.test(registered) ? [NodePath.win32.dirname(registered)] : []),
      NodePath.join(localAppData(host), "Docker", "wsl"),
    ];
    for (const folder of folders) {
      if (yield* Effect.promise(() => exists(folder))) return folder;
    }
    return null;
  });

  const usage = (program: string) =>
    run(program, ["system", "df", "--format", "{{json .}}"], { timeout: "2 minutes" }).pipe(
      Effect.map((output) => (output?.ok ? parseDockerUsage(output.stdout) : null)),
    );

  const start = (program: string, app: string | null) =>
    Effect.gen(function* () {
      const started =
        app === null
          ? null
          : host.platform === "darwin"
            ? yield* run("open", ["-g", "-a", app])
            : yield* run("cmd.exe", ["/d", "/s", "/c", "start", "", app]);
      if (!started?.ok)
        return failedOutcome("Could not start Docker. Open it yourself, then scan again.");
      for (let attempt = 0; attempt < 60; attempt += 1) {
        yield* Effect.sleep("2 seconds");
        if ((yield* run(program, ["info", "--format", "{{.ID}}"]))?.ok) {
          return { status: "done", freedBytes: 0, refresh: true } satisfies ClearOutcome;
        }
      }
      return failedOutcome("Docker took too long to start. Open it, then scan again.");
    });

  const prune = (program: string, partIds: ReadonlySet<string> | null, disk: number | null) =>
    Effect.gen(function* () {
      const wants = (id: string) => partIds === null || partIds.has(id);
      const clearedPartIds: string[] = [];
      const freed: Array<number | null> = [];
      let failures = 0;
      for (const [id, args] of [
        ["images", ["image", "prune", "--all", "--force"]],
        ["build-cache", ["builder", "prune", "--all", "--force"]],
      ] as const) {
        if (!wants(id)) continue;
        const output = yield* run(program, args, { timeout: "30 minutes" });
        if (!output?.ok) {
          failures += 1;
          continue;
        }
        clearedPartIds.push(id);
        freed.push(parseReclaimed(output.stdout));
      }
      if (clearedPartIds.length === 0) {
        return failures > 0
          ? failedOutcome("Docker could not clear these. Check that it is running.")
          : skipped("Nothing was selected.");
      }
      const cleared = sumBytes(freed);
      const trouble =
        failures > 0 ? ["Docker could not clear everything. Check that it is running."] : [];
      const status = failures > 0 ? "failed" : "done";
      // On Windows the disk file keeps its size until Docker compacts it.
      if (host.platform === "win32") {
        const size = disk === null ? "keeps its size" : `stays at ${formatBytes(disk)}`;
        const words =
          cleared === 0
            ? ["Docker had nothing to clear."]
            : [
                `Cleared ${cleared === null ? "files" : formatBytes(cleared)} inside Docker.`,
                `Its disk file ${size}, and Docker reuses that space.`,
              ];
        return {
          status,
          freedBytes: 0,
          clearedPartIds,
          message: [...words, ...trouble].join(" "),
        } satisfies ClearOutcome;
      }
      return {
        status,
        freedBytes: cleared,
        clearedPartIds,
        ...(trouble.length > 0 ? { message: trouble.join(" ") } : {}),
      } satisfies ClearOutcome;
    });

  return {
    id: LINE,
    collect: Effect.gen(function* () {
      const program = yield* locate;
      const diskFolder = yield* findDisk;
      const app = yield* findApp;
      const canStart = app !== null;
      if (program === null && diskFolder === null) return NOTHING;
      const now = program === null ? null : yield* usage(program);
      if (now === null && diskFolder === null && !canStart) return NOTHING;
      return {
        requests: diskFolder ? [{ key: DISK, path: diskFolder, count: "allocated" as const }] : [],
        describe: (sizes) => {
          const disk = sizes.get(DISK)?.bytes ?? null;
          const bytes = disk ?? now?.total ?? null;
          const lines: SourceLine[] = [
            {
              id: LINE,
              category: "virtual",
              title: "Docker",
              bytes,
              ...(diskFolder ? { path: diskFolder } : {}),
              ...(bytes === null ? { note: "Start Docker to see its size" } : {}),
            },
          ];
          if (program === null) return { lines, items: [] };
          const items: SourceItem[] = [];
          if (now === null) {
            if (canStart) {
              items.push({
                item: {
                  id: START,
                  group: "check",
                  title: "Docker",
                  detail:
                    "Docker isn't running. Start it to see which images and build cache it can clear.",
                  bytes,
                  parts: [],
                  action: { label: "Start", destructive: false },
                },
                lineIds: [],
              });
            }
            return { lines, items };
          }
          const parts: StoragePart[] = [
            { id: "images", title: "Images no container uses", bytes: now.images },
            { id: "build-cache", title: "Build cache", bytes: now.buildCache },
          ]
            .filter((part) => part.bytes !== 0)
            .map((part) => ({ ...part, selectable: true }));
          if (parts.length > 0) {
            const images = parts.some((part) => part.id === "images");
            items.push({
              item: {
                id: CLEAR,
                group: "check",
                title: !images
                  ? "Docker build cache"
                  : parts.length > 1
                    ? "Docker images and build cache"
                    : "Docker images",
                detail: `${
                  images
                    ? "Images you built yourself have to be built again."
                    : "The next Docker build takes longer."
                } Volumes and containers stay.`,
                bytes: sumBytes(parts.map((part) => part.bytes)),
                parts,
                action: {
                  label: "Clear",
                  destructive: true,
                  confirm: {
                    // The list under it says which of the two are picked.
                    title: "Clear this from Docker?",
                    text:
                      (images
                        ? "Docker downloads public images again, but images you built have to be built again. "
                        : "The next Docker build takes longer. ") +
                      "Volumes and containers stay." +
                      (host.platform === "win32" ? " Docker's disk file keeps its size." : ""),
                  },
                },
              },
              lineIds: [LINE],
            });
          }
          return { lines, items };
        },
        clear: ({ itemId, partIds, sizes }) => {
          if (program === null) return null;
          if (itemId === START) {
            return now === null
              ? start(program, app)
              : Effect.succeed({ status: "done", freedBytes: 0, refresh: true });
          }
          if (itemId !== CLEAR) return null;
          return now === null
            ? Effect.succeed(skipped("Docker isn't running. Start it, then scan again."))
            : prune(program, partIds, sizes.get(DISK)?.bytes ?? null);
        },
      };
    }),
  };
}

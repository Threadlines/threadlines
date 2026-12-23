// @effect-diagnostics nodeBuiltinImport:off
/**
 * Download caches, by their usual places. Only child folders a tool is known to
 * write are cleared, never the cache folder itself: a wrong setting must not
 * turn "clear the cache" into "delete this folder".
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { StorageItem, StoragePart } from "@threadlines/contracts";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Effect from "effect/Effect";

import type { ProcessRow } from "../../diagnostics/ProcessDiagnostics.ts";
import type { FolderCleared, FolderClearing } from "../folderClearing.ts";
import {
  busyTool,
  ELECTRON_BUILDER,
  GRADLE,
  HOMEBREW,
  NODE_GYP,
  NODE_INSTALLERS,
  NPM,
  PIP,
  PLAYWRIGHT,
  PNPM,
  runsFromFolder,
  SWIFT,
  type ToolMatch,
  UV,
  XCODE,
} from "../toolProcesses.ts";
import {
  type ClearOutcome,
  failedOutcome,
  localAppData,
  type MeasuredSize,
  skipped,
  type SourceItem,
  type SourceLine,
  type StorageHost,
  type StorageSource,
  sumBytes,
  userCaches,
} from "./source.ts";

export interface CacheFolder {
  readonly id: string;
  readonly title: string;
  /** The row's words when it gets a row of its own. */
  readonly detail: string;
  /** Where it may be, best first. The first one that exists counts. */
  readonly roots: (host: StorageHost) => ReadonlyArray<string>;
  /** Folders inside that the tool writes. Everything else stays. */
  readonly child: RegExp;
  /** What the tool writes at the top of such a folder. A folder with anything else stays. */
  readonly entry?: RegExp;
  /** A file the tool always writes, in the cache itself or in each such folder. */
  readonly proof?: { readonly in: "root" | "child"; readonly file: string };
  readonly tools: ReadonlyArray<ToolMatch>;
  /** Projects link to its files or clone them, so only what nothing shares comes free. */
  readonly shared?: boolean;
}

/** What the system itself drops into any folder. */
const SYSTEM_FILE = /^(?:\.DS_Store|desktop\.ini|Thumbs\.db|\.localized)$/iu;

const inCaches =
  (...names: string[]) =>
  (host: StorageHost) => [NodePath.join(userCaches(host), ...names)];

const NPM_CACHE = {
  child: /^_cacache$/u,
  entry: /^(?:content-v\d+|index-v\d+|tmp|_lastverified)$/u,
  tools: [NPM],
} satisfies Partial<CacheFolder>;

export const DOWNLOAD_CACHES: ReadonlyArray<CacheFolder> = [
  {
    id: "npm",
    title: "npm",
    detail: "npm downloads packages again when a project needs them.",
    roots: (host) => [
      ...(host.env.npm_config_cache ? [host.env.npm_config_cache] : []),
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "npm-cache")
        : NodePath.join(host.home, ".npm"),
    ],
    ...NPM_CACHE,
  },
  {
    id: "npm-home",
    title: "npm (user folder)",
    detail: "npm downloads packages again when a project needs them.",
    // Where npm goes on Windows when it is started without LOCALAPPDATA.
    roots: (host) => (host.platform === "win32" ? [NodePath.join(host.home, "npm-cache")] : []),
    ...NPM_CACHE,
  },
  {
    id: "pnpm-metadata",
    title: "pnpm downloads",
    detail: "pnpm looks these up again when a project needs them.",
    roots: (host) => [
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "pnpm-cache")
        : NodePath.join(userCaches(host), "pnpm"),
    ],
    child: /^(?:metadata(?:-[\w.-]+)?|v\d+|dlx)$/u,
    tools: [PNPM],
  },
  {
    id: "electron",
    title: "Electron",
    detail: "Electron downloads itself again for the next install or build.",
    roots: (host) => [
      ...(host.env.electron_config_cache ? [host.env.electron_config_cache] : []),
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "electron", "Cache")
        : NodePath.join(userCaches(host), "electron"),
    ],
    child: /^[0-9a-f]{64}$/u,
    entry: /^(?:electron|chromedriver|ffmpeg|mksnapshot|hunspell|libcxx|node|SHASUMS)/iu,
    tools: [...NODE_INSTALLERS, ELECTRON_BUILDER],
  },
  {
    id: "pip",
    title: "pip",
    detail: "pip downloads packages again when a project needs them.",
    roots: (host) => [
      ...(host.env.PIP_CACHE_DIR ? [host.env.PIP_CACHE_DIR] : []),
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "pip", "Cache")
        : NodePath.join(userCaches(host), "pip"),
    ],
    child: /^(?:http|http-v2|wheels|selfcheck)$/u,
    entry: /^[0-9a-f]+(?:\.json)?$/u,
    tools: [PIP],
  },
  {
    id: "uv",
    title: "uv",
    detail: "uv downloads packages again when a project needs them.",
    // uv keeps to ~/.cache on the Mac too.
    roots: (host) => [
      ...(host.env.UV_CACHE_DIR ? [host.env.UV_CACHE_DIR] : []),
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "uv", "cache")
        : NodePath.join(host.env.XDG_CACHE_HOME || NodePath.join(host.home, ".cache"), "uv"),
    ],
    child:
      /^(?:archive|binaries|builds|built-wheels|environments|files|flat-index|git|interpreter|python|sdists|simple|wheels)-v\d+$/u,
    proof: { in: "root", file: "CACHEDIR.TAG" },
    tools: [UV],
    shared: true,
  },
  {
    id: "node-gyp",
    title: "node-gyp",
    detail: "node-gyp downloads Node's headers again for the next native build.",
    roots: (host) => [
      host.platform === "win32"
        ? NodePath.join(localAppData(host), "node-gyp", "Cache")
        : NodePath.join(userCaches(host), "node-gyp"),
    ],
    child: /^\d+\.\d+\.\d+(?:-[\w.]+)?$/u,
    entry: /^(?:include|installVersion|x64|ia32|arm64|win-x64|win-x86|win-arm64)$/u,
    tools: [NODE_GYP, ...NODE_INSTALLERS],
  },
  {
    id: "swiftpm",
    title: "Swift packages",
    detail: "Xcode and Swift download packages again for the next build.",
    roots: (host) => (host.platform === "darwin" ? inCaches("org.swift.swiftpm")(host) : []),
    child: /^(?:repositories|manifests|artifacts)$/u,
    tools: [SWIFT, XCODE],
  },
  {
    id: "homebrew",
    title: "Homebrew",
    detail: "Homebrew downloads these again when it needs them.",
    roots: (host) => [
      ...(host.env.HOMEBREW_CACHE ? [host.env.HOMEBREW_CACHE] : []),
      ...(host.platform === "win32" ? [] : inCaches("Homebrew")(host)),
    ],
    child: /^downloads$/u,
    entry: /^[0-9a-f]{64}--/u,
    tools: [HOMEBREW],
  },
  {
    id: "gradle",
    title: "Gradle",
    detail: "Gradle downloads and builds these again for the next Android or Java build.",
    // Beside `caches` are gradle.properties and init scripts, which can hold passwords.
    roots: (host) => [
      ...(host.env.GRADLE_USER_HOME ? [host.env.GRADLE_USER_HOME] : []),
      NodePath.join(host.home, ".gradle"),
    ],
    child: /^caches$/u,
    entry:
      /^(?:\d+(?:\.\d+)+(?:-[\w.-]+)?|(?:modules|jars|build-cache|transforms|journal|files|artifacts)-\d+|keyrings|CACHEDIR\.TAG|user-id\.txt(?:\.lock)?|.+\.lock)$/u,
    tools: [GRADLE],
  },
];

/** Its own row: Xcode copies these from a connected iPhone, so they are not downloads. */
export const XCODE_DEVICE_FILES: ReadonlyArray<CacheFolder> = [
  ["iOS", "xcode-ios"],
  ["watchOS", "xcode-watchos"],
  ["tvOS", "xcode-tvos"],
  ["visionOS", "xcode-visionos"],
].map(([system, id]) => ({
  id: id!,
  title: `${system} device files`,
  detail: "",
  roots: (host) =>
    host.platform === "darwin"
      ? [NodePath.join(host.home, "Library", "Developer", "Xcode", `${system} DeviceSupport`)]
      : [],
  // "iPhone17,1 26.1 (23B85)", or "17.0 (21A329) arm64e" from older versions.
  child: /\d+\.\d+.*\(\w+\)(?: \w+)?$/u,
  tools: [XCODE],
}));

export const TEST_BROWSERS: ReadonlyArray<CacheFolder> = [
  {
    id: "playwright",
    title: "Playwright browsers",
    detail: "",
    roots: (host) => [
      ...(host.env.PLAYWRIGHT_BROWSERS_PATH && host.env.PLAYWRIGHT_BROWSERS_PATH !== "0"
        ? [host.env.PLAYWRIGHT_BROWSERS_PATH]
        : []),
      ...inCaches("ms-playwright")(host),
    ],
    // Not the profiles beside them: those can hold sign-ins.
    child:
      /^(?:chromium|chromium_headless_shell|chromium-tip-of-tree|chromium_headless_shell-tip-of-tree|chrome|msedge|firefox|firefox-beta|webkit|ffmpeg|winldd|android)-\d+$/u,
    proof: { in: "child", file: "INSTALLATION_COMPLETE" },
    tools: [PLAYWRIGHT],
  },
  {
    id: "puppeteer",
    title: "Puppeteer browsers",
    detail: "",
    roots: (host) => [
      ...(host.env.PUPPETEER_CACHE_DIR ? [host.env.PUPPETEER_CACHE_DIR] : []),
      NodePath.join(host.home, ".cache", "puppeteer"),
    ],
    child: /^(?:chrome|chrome-headless-shell|chromium|chromedriver|firefox)$/u,
    entry: /^(?:mac|mac_arm|win32|win64|linux|linux_arm)-[\w.@-]+$/u,
    tools: NODE_INSTALLERS,
  },
];

export interface CacheRowWords {
  readonly itemId: string;
  readonly group: "safe" | "check";
  readonly category: SourceLine["category"];
  readonly title: string;
  readonly detail: string;
  readonly action?: StorageItem["action"];
  /** A cache this large gets a row of its own instead of a place in the shared one. */
  readonly ownRowBytes?: number;
}

interface FoundFolder {
  readonly folder: CacheFolder;
  readonly root: string;
}

const isFolder = (target: string) =>
  NodeFs.stat(target).then(
    (stat) => stat.isDirectory(),
    () => false,
  );

const isThere = (folder: string, file: string) =>
  NodeFs.stat(NodePath.join(folder, file)).then(
    (stat) => stat.isFile(),
    () => false,
  );

/** A setting can name any folder. One with the user's own files in it is not a cache. */
async function holdsHome(root: string, host: StorageHost): Promise<boolean> {
  const [cache, home] = await Promise.all(
    [root, host.home].map((path) => NodeFs.realpath(path).catch(() => NodePath.resolve(path))),
  );
  return isWorkspacePathAtOrInside(home!, cache!);
}

/** Below this a cache is not worth a line. */
const WORTH_A_LINE = 10_000_000;

const key = (id: string) => `cache:${id}`;

export interface CacheDeps {
  readonly host: StorageHost;
  readonly clearing: FolderClearing;
  /** Null when the process list can't be read. */
  readonly processes: Effect.Effect<ReadonlyArray<
    Pick<ProcessRow, "pid" | "ppid" | "command">
  > | null>;
}

export function cacheFolderSource(
  deps: CacheDeps,
  folders: ReadonlyArray<CacheFolder>,
  words: CacheRowWords,
): StorageSource {
  const find = Effect.promise(async () => {
    const found: FoundFolder[] = [];
    const taken = new Set<string>();
    for (const folder of folders) {
      for (const root of folder.roots(deps.host)) {
        if (!NodePath.isAbsolute(root) || !(await isFolder(root))) continue;
        if (await holdsHome(root, deps.host)) continue;
        if (folder.proof?.in === "root" && !(await isThere(root, folder.proof.file))) continue;
        // npm's setting may name the folder that is also npm's second place.
        const real = await NodeFs.realpath(root).catch(() => root);
        const files = `${folder.child.source} in ${real}`;
        if (taken.has(files)) break;
        taken.add(files);
        found.push({ folder, root });
        break;
      }
    }
    return found;
  });

  /** The children to clear, with what each holds. */
  const sizes = (entry: FoundFolder, size: MeasuredSize | undefined) => {
    const children = (size?.children ?? []).filter((child) =>
      entry.folder.child.test(NodePath.basename(child.path)),
    );
    const sum = sumBytes(children.map((child) => child.bytes));
    // A file linked from two of them counts in both, and once in the whole.
    const bytes = sum === null || size?.bytes == null ? sum : Math.min(sum, size.bytes);
    return { children, bytes, upTo: children.some((child) => !child.exact) };
  };

  const clearOne = (entry: FoundFolder, size: MeasuredSize | undefined) =>
    Effect.gen(function* () {
      const { folder, root } = entry;
      const rows = yield* deps.processes;
      if (rows === null) {
        return skipped(`Could not check whether anything is using ${folder.title}. Try again.`);
      }
      const busy = busyTool(rows, folder.tools);
      if (busy) return skipped(`${busy.name} is running. Try again once it stops.`);
      const real = yield* Effect.promise(() => NodeFs.realpath(root).catch(() => root));
      const names = yield* Effect.promise(() =>
        NodeFs.readdir(root, { withFileTypes: true })
          .then((entries) =>
            entries
              .filter((child) => child.isDirectory() && folder.child.test(child.name))
              .map((child) => child.name),
          )
          .catch(() => null),
      );
      if (names === null) return failedOutcome(`Could not read the ${folder.title} folder.`);
      // Not the whole folder: `npx` runs programs from beside npm's downloads.
      const runs = names.some((name) =>
        [root, real].some((at) =>
          runsFromFolder(rows, NodePath.join(at, name), deps.host.platform),
        ),
      );
      if (runs) {
        return skipped(
          `Something is running from the ${folder.title} folder. Try again once it stops.`,
        );
      }
      const bytesOf = new Map(
        sizes(entry, size).children.map((child) => [NodePath.basename(child.path), child.bytes]),
      );
      let freed: number | null = names.length === 0 ? 0 : null;
      const troubles = new Set<FolderCleared | "foreign">();
      for (const name of names) {
        const at = NodePath.join(root, name);
        const isTools = yield* Effect.promise(
          async () =>
            (!folder.entry || (await onlyKnown(at, folder.entry))) &&
            (folder.proof?.in !== "child" || (await isThere(at, folder.proof.file))),
        );
        if (!isTools) {
          troubles.add("foreign");
          continue;
        }
        const result = yield* deps.clearing.clear({ root, name });
        if (result === "cleared" || result === "partly") {
          freed = (freed ?? 0) + (bytesOf.get(name) ?? 0);
        }
        if (result !== "cleared" && result !== "missing") troubles.add(result);
      }
      const message = troubles.has("foreign")
        ? `Some of the ${folder.title} folder was left alone, because Threadlines does not recognize everything in it.`
        : troubles.has("in-use")
          ? `Some ${folder.title} files are in use. Try again later.`
          : troubles.has("not-safe")
            ? `Some of the ${folder.title} folder was left alone, because it leads somewhere else.`
            : troubles.has("partly")
              ? `Some ${folder.title} files could not be deleted. Threadlines tries again when it restarts.`
              : undefined;
      if (freed === null) return skipped(message ?? "Nothing left to clear.");
      return {
        status: "done",
        freedBytes: freed,
        ...(message ? { message } : {}),
      } satisfies ClearOutcome;
    });

  return {
    id: words.itemId,
    collect: find.pipe(
      Effect.map((found) => {
        const isOwnRow = (bytes: number | null) =>
          words.ownRowBytes !== undefined && bytes !== null && bytes >= words.ownRowBytes;
        return {
          requests: found.map(({ folder, root }) => ({
            key: key(folder.id),
            path: root,
            count: folder.shared ? ("freed" as const) : ("allocated" as const),
            children: true,
          })),
          describe: (all) => {
            const lines: SourceLine[] = [];
            const items: SourceItem[] = [];
            const shared: Array<{ part: StoragePart; lineId: string }> = [];
            let sharedUpTo = false;
            for (const entry of found) {
              const { folder, root } = entry;
              const size = all.get(key(folder.id));
              if (!size || size.missing) continue;
              const { bytes, upTo } = sizes(entry, size);
              if (bytes !== null && bytes < WORTH_A_LINE) continue;
              const lineId = key(folder.id);
              // The whole folder is the line. What can be cleared may be less.
              lines.push({
                id: lineId,
                category: words.category,
                title: folder.title,
                bytes: size.bytes,
                path: root,
                ...(size.bytes === null ? { note: "Could not read" } : {}),
              });
              if (bytes === null) continue;
              if (isOwnRow(bytes)) {
                items.push({
                  item: {
                    id: lineId,
                    group: words.group,
                    title: /(?:downloads|packages)$/u.test(folder.title)
                      ? folder.title
                      : `${folder.title} cache`,
                    detail: folder.detail,
                    bytes,
                    parts: [],
                    ...(upTo ? { upTo } : {}),
                  },
                  lineIds: [lineId],
                });
              } else {
                if (upTo) sharedUpTo = true;
                shared.push({
                  part: { id: folder.id, title: folder.title, bytes, selectable: true },
                  lineId,
                });
              }
            }
            shared.sort((left, right) => (right.part.bytes ?? 0) - (left.part.bytes ?? 0));
            if (shared.length > 0) {
              items.push({
                item: {
                  id: words.itemId,
                  group: words.group,
                  title: items.length > 0 ? `Other ${words.title.toLowerCase()}` : words.title,
                  detail: words.detail,
                  bytes: sumBytes(shared.map(({ part }) => part.bytes)),
                  parts: shared.map(({ part }) => part),
                  ...(sharedUpTo ? { upTo: true } : {}),
                  ...(words.action ? { action: words.action } : {}),
                },
                lineIds: shared.map(({ lineId }) => lineId),
              });
            }
            return { lines, items };
          },
          clear: ({ itemId, partIds, sizes: all, progress }) => {
            const own = found.filter(({ folder }) => key(folder.id) === itemId);
            if (own.length === 0 && itemId !== words.itemId) return null;
            const picked =
              own.length > 0
                ? own
                : found.filter(({ folder }) => {
                    const { bytes } = sizes({ folder, root: "" }, all.get(key(folder.id)));
                    if (bytes === null || bytes < WORTH_A_LINE || isOwnRow(bytes)) return false;
                    return partIds === null || partIds.has(folder.id);
                  });
            return Effect.gen(function* () {
              const outcomes: ClearOutcome[] = [];
              const clearedPartIds: string[] = [];
              const lineIds: string[] = [];
              for (const entry of picked) {
                yield* progress(`Clearing ${entry.folder.title}`);
                const outcome = yield* clearOne(entry, all.get(key(entry.folder.id)));
                if (outcome.status === "done") clearedPartIds.push(entry.folder.id);
                if (outcome.freedBytes) lineIds.push(key(entry.folder.id));
                outcomes.push(outcome);
              }
              return { ...combine(outcomes), clearedPartIds, lineIds };
            });
          },
        };
      }),
    ),
  };
}

async function onlyKnown(folder: string, entry: RegExp): Promise<boolean> {
  const names = await NodeFs.readdir(folder).catch(() => null);
  return names !== null && names.every((name) => entry.test(name) || SYSTEM_FILE.test(name));
}

/** One answer for a row that cleared several things. */
export function combine(outcomes: ReadonlyArray<ClearOutcome>): ClearOutcome {
  if (outcomes.length === 0) return skipped("Nothing left to clear. Scan again.");
  const messages = [...new Set(outcomes.flatMap((outcome) => outcome.message ?? []))];
  const message = messages.length > 0 ? { message: messages.join(" ") } : {};
  const status = (["done", "failed", "skipped"] as const).find((one) =>
    outcomes.some((outcome) => outcome.status === one),
  )!;
  // One that failed partway may have freed something too.
  return {
    status,
    freedBytes: sumBytes(outcomes.map((outcome) => outcome.freedBytes)),
    ...message,
  };
}

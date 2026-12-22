// @effect-diagnostics nodeBuiltinImport:off
/**
 * Folders the page only shows. On the Mac this leaves out Documents, Desktop,
 * Downloads, Photos, Messages, Trash and app containers: reading those can
 * raise a permission prompt in Threadlines' name.
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AskPowerShell } from "./recycleBin.ts";
import {
  type CategoryId,
  localAppData,
  type SourceLine,
  type StorageHost,
  type StorageSource,
  sumBytes,
  userCaches,
} from "./source.ts";

interface Place {
  readonly id: string;
  readonly category: CategoryId;
  readonly title: string;
  readonly paths: ReadonlyArray<string>;
  readonly skip?: ReadonlyArray<string>;
  readonly note?: string;
}

export interface ThreadlinesFolders {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly worktrees: ReadonlyArray<string>;
}

/** Below this a place is left to "Apps and other files". */
const WORTH_A_LINE = 10_000_000;

function agentPlaces(host: StorageHost, own: ThreadlinesFolders): Place[] {
  const home = (...names: string[]) => NodePath.join(host.home, ...names);
  const antigravity = NodePath.join(own.stateDir, "providers", "antigravity");
  const agent = (id: string, title: string, ...paths: string[]): Place => ({
    id: `agent:${id}`,
    category: "agents",
    title,
    paths,
  });
  return [
    agent("codex", "Codex", host.env.CODEX_HOME || home(".codex")),
    agent("claude", "Claude", host.env.CLAUDE_CONFIG_DIR || home(".claude")),
    agent("antigravity", "Antigravity", antigravity, home(".gemini")),
    agent("cursor", "Cursor agent", home(".cursor")),
    agent("grok", "Grok", home(".grok")),
    agent("opencode", "OpenCode", home(".opencode"), home(".local", "share", "opencode")),
    agent("pi", "Pi", home(".pi")),
    agent("copilot", "Copilot", home(".copilot")),
    {
      id: "agent:threadlines",
      category: "agents",
      title: "Threadlines history, pages and logs",
      paths: [own.baseDir],
      skip: [antigravity, ...own.worktrees],
    },
    {
      id: "agent:threadlines-old",
      category: "agents",
      title: "Old Threadlines data folder (.badcode)",
      paths: [home(".badcode")],
      note: "It can hold the only copy of older threads, so Threadlines never deletes it.",
    },
  ];
}

function otherPlaces(host: StorageHost): Place[] {
  const home = (...names: string[]) => NodePath.join(host.home, ...names);
  const caches = (...names: string[]) => NodePath.join(userCaches(host), ...names);
  const windows = host.platform === "win32";
  const mac = host.platform === "darwin";
  const place = (id: string, category: CategoryId, title: string, ...paths: string[]): Place => ({
    id: `place:${id}`,
    category,
    title,
    paths,
  });
  return [
    place("virtualbox", "virtual", "VirtualBox", home("VirtualBox VMs")),
    ...(mac
      ? [
          place("parallels", "virtual", "Parallels", home("Parallels")),
          place("tart", "virtual", "Tart", home(".tart")),
          place(
            "xcode-build",
            "caches",
            "Xcode build files",
            home("Library/Developer/Xcode/DerivedData"),
          ),
          place(
            "xcode-archives",
            "other",
            "Xcode archives",
            home("Library/Developer/Xcode/Archives"),
          ),
          place("apps", "other", "Apps", "/Applications", home("Applications")),
        ]
      : []),
    ...(windows
      ? [
          place(
            "bluestacks",
            "virtual",
            "BlueStacks",
            NodePath.win32.join(host.env.ProgramData ?? "C:\\ProgramData", "BlueStacks_nxt"),
          ),
          place(
            "nvidia",
            "other",
            "NVIDIA shader cache",
            NodePath.win32.join(localAppData(host), "NVIDIA", "DXCache"),
          ),
        ]
      : []),
    // Other tools' downloads. Shown, so the numbers add up, but not offered.
    place("bun", "caches", "Bun", home(".bun", "install", "cache")),
    place("cargo", "caches", "Cargo", home(".cargo", "registry"), home(".cargo", "git")),
    place(
      "go",
      "caches",
      "Go",
      home("go", "pkg", "mod"),
      windows ? localAppData(host) + "\\go-build" : caches("go-build"),
    ),
    place("maven", "caches", "Maven", home(".m2", "repository")),
    place("nuget", "caches", "NuGet", home(".nuget", "packages")),
    place(
      "yarn",
      "caches",
      "Yarn",
      windows ? caches("Yarn", "Cache") : mac ? caches("Yarn") : caches("yarn"),
      home(".yarn", "berry", "cache"),
    ),
    ...(mac
      ? [place("cocoapods", "caches", "CocoaPods", caches("CocoaPods"), home(".cocoapods"))]
      : []),
  ];
}

const Folders = Schema.Struct({
  wsl: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  games: Schema.Array(Schema.Struct({ launcher: Schema.String, path: Schema.String })),
  steam: Schema.NullOr(Schema.String),
  personal: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
});
const decodeFolders = Schema.decodeUnknownOption(Schema.fromJsonString(Folders));

/**
 * What only the registry knows: where WSL, game launchers and personal folders
 * are. In a block of its own, because the server's other questions share the
 * session.
 */
export const WINDOWS_FOLDERS_SCRIPT = [
  "& {",
  "$ErrorActionPreference = 'SilentlyContinue';",
  "$wsl = @(Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' | Get-ItemProperty | Where-Object { $_.BasePath -and $_.DistributionName -notlike 'docker-desktop*' } | ForEach-Object { @{ name = [string]$_.DistributionName; path = ([string]$_.BasePath) -replace '^\\\\\\\\\\?\\\\', '' } });",
  "$games = @('HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' | ForEach-Object { Get-ChildItem $_ | Get-ItemProperty } | Where-Object { $_.InstallLocation } | ForEach-Object { $launcher = if ($_.UninstallString -match 'Battle\\.net') { 'Battle.net' } elseif ($_.UninstallString -match 'RiotClient') { 'Riot' } else { $null }; if ($launcher) { @{ launcher = $launcher; path = [string]$_.InstallLocation } } });",
  "$epic = @(Get-ChildItem (Join-Path $env:ProgramData 'Epic\\EpicGamesLauncher\\Data\\Manifests') -Filter *.item | ForEach-Object { (Get-Content -Raw -Encoding UTF8 $_.FullName | ConvertFrom-Json).InstallLocation } | Where-Object { $_ } | ForEach-Object { @{ launcher = 'Epic Games'; path = [string]$_ } });",
  "$steam = (Get-ItemProperty 'HKCU:\\Software\\Valve\\Steam').SteamPath;",
  "$personal = @('Desktop', 'MyDocuments', 'MyPictures', 'MyVideos', 'MyMusic' | ForEach-Object { @{ name = $_ -replace '^My', ''; path = [Environment]::GetFolderPath($_) } }) + @(@{ name = 'Downloads'; path = (Join-Path $env:USERPROFILE 'Downloads') });",
  "if ($env:OneDrive) { $personal += @{ name = 'OneDrive'; path = $env:OneDrive } };",
  "$json = @{ wsl = @($wsl); games = @($games) + @($epic); steam = $steam; personal = @($personal | Where-Object { $_.path }) } | ConvertTo-Json -Compress -Depth 4;",
  // The session prints in the PC's old code page, which has no room for most names.
  "[regex]::Replace($json, '[^\\x00-\\x7F]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value })",
  "}",
].join(" ");

/** Steam writes each game's size in its manifest, so its huge folders need no walk. */
export function readSteamManifest(text: string): number | null {
  const match = /"SizeOnDisk"\s+"(\d+)"/iu.exec(text);
  return match ? Number(match[1]) : null;
}

export function readSteamLibraries(text: string): string[] {
  return [...text.matchAll(/"path"\s+"((?:[^"\\]|\\.)+)"/giu)].map((match) =>
    match[1]!.replaceAll("\\\\", "\\"),
  );
}

async function steamGames(steam: string, drive: string): Promise<number | null> {
  const libraries = await NodeFs.readFile(
    NodePath.join(steam, "steamapps", "libraryfolders.vdf"),
    "utf8",
  ).then(readSteamLibraries, () => []);
  const sizes: Array<number | null> = [];
  for (const library of new Set(
    [NodePath.normalize(steam), ...libraries].map((path) => path.toLowerCase()),
  )) {
    if (!library.startsWith(drive.toLowerCase())) continue;
    const folder = NodePath.join(library, "steamapps");
    for (const name of await NodeFs.readdir(folder).catch(() => [])) {
      if (!/^appmanifest_\d+\.acf$/iu.test(name)) continue;
      sizes.push(
        await NodeFs.readFile(NodePath.join(folder, name), "utf8").then(
          readSteamManifest,
          () => null,
        ),
      );
    }
  }
  return sumBytes(sizes);
}

const PERSONAL_TITLES: Readonly<Record<string, string>> = {
  Documents: "Documents",
  Pictures: "Pictures",
  Videos: "Videos",
  Music: "Music",
  Desktop: "Desktop",
  Downloads: "Downloads",
  OneDrive: "OneDrive",
};

export function placesSource(deps: {
  readonly host: StorageHost;
  readonly ask: AskPowerShell;
  readonly folders: Effect.Effect<ThreadlinesFolders>;
}): StorageSource {
  const { host } = deps;
  return {
    id: "places",
    collect: Effect.gen(function* () {
      const places = [...agentPlaces(host, yield* deps.folders), ...otherPlaces(host)];
      const known: SourceLine[] = [];
      if (host.platform === "win32") {
        const answer = yield* deps.ask(WINDOWS_FOLDERS_SCRIPT, 30_000);
        const found = Option.getOrNull(decodeFolders(answer?.trim() ?? ""));
        const drive = NodePath.win32.parse(host.home).root;
        if (found) {
          for (const distro of found.wsl) {
            places.push({
              id: `wsl:${distro.name}`,
              category: "virtual",
              title: `${distro.name} (WSL)`,
              paths: [distro.path],
            });
          }
          for (const launcher of new Set(found.games.map((game) => game.launcher))) {
            places.push({
              id: `games:${launcher}`,
              category: "other",
              title: `${launcher} games`,
              paths: [
                ...new Set(
                  found.games
                    .filter((game) => game.launcher === launcher)
                    .map((game) => game.path)
                    .filter((path) => {
                      const { root } = NodePath.win32.parse(NodePath.win32.normalize(path));
                      return (
                        // The line is about this drive, and games are often on two.
                        root.toLowerCase() === drive.toLowerCase() &&
                        // A launcher that names a drive root would count the whole drive.
                        root !== NodePath.win32.normalize(path)
                      );
                    }),
                ),
              ],
            });
          }
          for (const folder of found.personal) {
            const title = PERSONAL_TITLES[folder.name];
            if (!title) continue;
            places.push({
              id: `personal:${folder.name}`,
              category: "other",
              title,
              paths: [folder.path],
            });
          }
          const steam = found.steam;
          const bytes = steam ? yield* Effect.promise(() => steamGames(steam, drive)) : null;
          if (bytes)
            known.push({ id: "games:steam", category: "other", title: "Steam games", bytes });
        }
      }
      const key = (place: Place, index: number) => `${place.id}#${index}`;
      return {
        requests: places.flatMap((place) =>
          place.paths.map((path, index) => ({
            key: key(place, index),
            path,
            count: "allocated" as const,
            ...(place.skip ? { skip: place.skip } : {}),
          })),
        ),
        describe: (sizes) => ({
          lines: [
            ...known,
            ...places.flatMap((place): SourceLine[] => {
              const found = place.paths.flatMap((_, index) => {
                const size = sizes.get(key(place, index));
                return size && !size.missing ? [size] : [];
              });
              if (found.length === 0) return [];
              const bytes = sumBytes(found.map((size) => size.bytes));
              if (bytes !== null && bytes < WORTH_A_LINE) return [];
              const note = place.note ?? (bytes === null ? "Could not read" : undefined);
              return [
                {
                  id: place.id,
                  category: place.category,
                  title: place.title,
                  bytes,
                  path: found[0]!.path,
                  ...(note ? { note } : {}),
                },
              ];
            }),
          ],
          items: [],
        }),
        clear: () => null,
      };
    }),
  };
}

// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * The drives a person would recognise as this computer's own, with their free
 * space. The Computers list asks for this often, so it only asks another
 * program when there is more than the main drive to tell apart.
 *
 * On macOS nothing here lists or opens a folder on another volume, which would
 * make macOS ask the user for permission.
 *
 * @module storage/measure/drives
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { StorageDrive } from "@threadlines/contracts";
import { runWindowsPowerShellQuery } from "@threadlines/shared/windowsPowerShellWorker";

import { HELPER_CWD } from "../../preview/processCwd.ts";

const COMMAND_TIMEOUT_MS = 3_000;
const WINDOWS_QUERY_TIMEOUT_MS = 5_000;
const WINDOWS_LIST_KEPT_MS = 5 * 60_000;

function run(command: string, args: ReadonlyArray<string>): Promise<string | null> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      {
        cwd: HELPER_CWD,
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

async function within<A>(promise: Promise<A>, ms: number): Promise<A | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Null when the drive does not answer. */
async function readDrive(input: {
  readonly id: string;
  readonly name: string;
  readonly main: boolean;
  /** Read instead of the mount point, when that is the surer way to the same volume. */
  readonly at?: string;
}): Promise<StorageDrive | null> {
  const stat = await within(NodeFs.statfs(input.at ?? input.id), COMMAND_TIMEOUT_MS);
  if (stat === null || stat.blocks <= 0) return null;
  return {
    id: input.id,
    name: input.name,
    totalBytes: stat.blocks * stat.bsize,
    freeBytes: Math.max(0, stat.bavail * stat.bsize),
    main: input.main,
  };
}

const mainFirst = (drives: ReadonlyArray<StorageDrive | null>): ReadonlyArray<StorageDrive> => {
  const found = drives.filter((drive): drive is StorageDrive => drive !== null);
  if (!found.some((drive) => drive.main)) throw new Error("The main drive could not be read.");
  return found;
};

export interface MacMount {
  readonly device: string;
  readonly path: string;
  readonly options: ReadonlySet<string>;
}

/** Reads `mount`, whose lines look like `/dev/disk5s1 on /Volumes/Work (apfs, local, journaled)`. */
export function parseMacMounts(output: string): ReadonlyArray<MacMount> {
  return output.split("\n").flatMap((line) => {
    const match = /^(.+?) on (\/.*) \(([^()]*)\)$/u.exec(line);
    if (match === null) return [];
    return [
      {
        device: match[1]!,
        path: match[2]!,
        options: new Set(match[3]!.split(",").map((option) => option.trim())),
      },
    ];
  });
}

/** Finder hides the volumes marked `nobrowse`: those are the system's own. */
export const isMacUserVolume = (mount: MacMount): boolean =>
  /^\/Volumes\/[^/]+$/u.test(mount.path) &&
  mount.device.startsWith("/dev/") &&
  mount.options.has("local") &&
  !mount.options.has("read-only") &&
  !mount.options.has("nobrowse");

/** Reads `diskutil info -plist`. False for disk images and firmware partitions. */
export function isMacRealDisk(plist: string): boolean {
  const value = (key: string) =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, "u").exec(plist)?.[1];
  const bus = value("BusProtocol");
  return bus !== undefined && bus !== "Disk Image" && value("Content") !== "EFI";
}

/** What a mounted volume is never changes, and asking takes a tenth of a second each. */
const macRealDisks = new Map<string, boolean>();

async function isRealDisk(mount: MacMount): Promise<boolean> {
  const key = `${mount.device}\0${mount.path}`;
  const known = macRealDisks.get(key);
  if (known !== undefined) return known;
  const plist = await run("/usr/sbin/diskutil", ["info", "-plist", mount.device]);
  if (plist === null) return false;
  const real = isMacRealDisk(plist);
  macRealDisks.set(key, real);
  return real;
}

async function readMacDrives(home: string): Promise<ReadonlyArray<StorageDrive>> {
  const entries = await NodeFs.readdir("/Volumes", { withFileTypes: true }).catch(() => []);
  // The start-up volume shows here as a link to /, under the name Finder uses.
  const links = await Promise.all(
    entries
      .filter((entry) => entry.isSymbolicLink())
      .map(async (entry) => ({
        name: entry.name,
        target: await NodeFs.readlink(`/Volumes/${entry.name}`).catch(() => null),
      })),
  );
  const startup = links.find((link) => link.target === "/")?.name ?? "Macintosh HD";
  const [homeStat, rootStat] = await Promise.all([NodeFs.stat(home), NodeFs.stat("/")]);
  const homeOnStartup = homeStat.dev === rootStat.dev;

  const mounts =
    homeOnStartup && entries.every((entry) => entry.isSymbolicLink())
      ? []
      : parseMacMounts((await run("/sbin/mount", [])) ?? "");
  const homePath = homeOnStartup ? "/" : await NodeFs.realpath(home);
  const homeMount = homeOnStartup
    ? undefined
    : mounts
        .filter((mount) => mount.path !== "/" && `${homePath}/`.startsWith(`${mount.path}/`))
        .toSorted((left, right) => right.path.length - left.path.length)[0];
  const others = await Promise.all(
    mounts
      .filter((mount) => mount.path !== homeMount?.path && isMacUserVolume(mount))
      .map(async (mount) => ((await isRealDisk(mount)) ? mount : null)),
  );
  return mainFirst(
    await Promise.all([
      readDrive(
        homeOnStartup
          ? { id: "/", name: startup, main: true, at: home }
          : {
              id: homeMount?.path ?? homePath,
              name: NodePath.basename(homeMount?.path ?? homePath) || homePath,
              main: true,
              at: home,
            },
      ),
      ...(homeOnStartup ? [] : [readDrive({ id: "/", name: startup, main: false })]),
      ...others.flatMap((mount) =>
        mount === null
          ? []
          : [readDrive({ id: mount.path, name: NodePath.basename(mount.path), main: false })],
      ),
    ]),
  );
}

export interface LinuxMount {
  /** The folder of the volume that is mounted: `/`, unless it is a bind mount or a subvolume. */
  readonly root: string;
  readonly path: string;
  readonly type: string;
  readonly source: string;
  readonly writable: boolean;
}

/** Reads `/proc/self/mountinfo` (proc_pid_mountinfo(5)). */
export function parseLinuxMounts(text: string): ReadonlyArray<LinuxMount> {
  const plain = (field: string) =>
    field.replace(/\\([0-7]{3})/gu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8)),
    );
  return text.split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const dash = fields.indexOf("-", 6);
    if (dash === -1 || fields.length < dash + 4) return [];
    const isWritable = (options: string) => options.split(",").includes("rw");
    return [
      {
        root: plain(fields[3]!),
        path: plain(fields[4]!),
        type: fields[dash + 1]!,
        source: plain(fields[dash + 2]!),
        writable: isWritable(fields[5]!) && isWritable(fields[dash + 3]!),
      },
    ];
  });
}

const isUnder = (path: string, folder: string): boolean =>
  folder === "/" || path === folder || path.startsWith(`${folder}/`);

const LINUX_SYSTEM_FOLDERS = ["/boot", "/efi", "/snap", "/var/snap", "/var/lib/docker", "/etc"];
const LINUX_IMAGE_TYPES = new Set(["squashfs", "iso9660", "udf", "erofs", "cramfs"]);

/** ZFS names each dataset after its pool, and they share the pool's space. */
const linuxVolume = (mount: LinuxMount): string =>
  mount.type === "zfs" ? `zfs:${mount.source.split("/")[0]}` : mount.source;

/** The mount with the home folder, then one for each other real volume that can be written to. */
export function chooseLinuxMounts(
  mounts: ReadonlyArray<LinuxMount>,
  home: string,
): { readonly main: LinuxMount | null; readonly others: ReadonlyArray<LinuxMount> } {
  let main: LinuxMount | null = null;
  for (const mount of mounts) {
    // Of two mounts on one folder, the later covers the earlier.
    if (isUnder(home, mount.path) && (main === null || mount.path.length >= main.path.length)) {
      main = mount;
    }
  }
  const taken = new Set(main === null ? [] : [linuxVolume(main)]);
  const others: LinuxMount[] = [];
  for (const mount of mounts) {
    const isRealDisk =
      mount.type === "zfs" ||
      (mount.source.startsWith("/dev/") &&
        !mount.source.startsWith("/dev/loop") &&
        !LINUX_IMAGE_TYPES.has(mount.type));
    const isWholeVolume = mount.root === "/" || mount.type === "btrfs";
    const isSystem = LINUX_SYSTEM_FOLDERS.some((folder) => isUnder(mount.path, folder));
    const volume = linuxVolume(mount);
    if (!mount.writable || !isRealDisk || !isWholeVolume || isSystem || taken.has(volume)) continue;
    taken.add(volume);
    others.push(mount);
  }
  return { main, others };
}

async function readLinuxDrives(home: string): Promise<ReadonlyArray<StorageDrive>> {
  const [text, homePath] = await Promise.all([
    NodeFs.readFile("/proc/self/mountinfo", "utf8").catch(() => ""),
    NodeFs.realpath(home).catch(() => home),
  ]);
  const { main, others } = chooseLinuxMounts(parseLinuxMounts(text), homePath);
  const mainPath = main?.path ?? "/";
  return mainFirst(
    await Promise.all([
      readDrive({ id: mainPath, name: mainPath, main: true, at: homePath }),
      ...others.map((mount) => readDrive({ id: mount.path, name: mount.path, main: false })),
    ]),
  );
}

export interface WindowsVolume {
  /** `C:\\`. */
  readonly root: string;
  readonly format: string;
}

/** Fixed drives that are unlocked and formatted. A line each, such as `C:\|NTFS`. */
const WINDOWS_FIXED_DRIVES_SCRIPT =
  "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name + '|' + $_.DriveFormat }";

export function parseWindowsVolumes(output: string): ReadonlyArray<WindowsVolume> {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^([A-Za-z]:\\)\|(.*)$/u.exec(line.trim());
    return match === null ? [] : [{ root: match[1]!.toUpperCase(), format: match[2]! }];
  });
}

let windowsVolumes: { readonly at: number; readonly volumes: ReadonlyArray<WindowsVolume> } | null =
  null;

/** Kept for a few minutes, or `keptMs`. Only the free space needs to be new each time. */
export async function readWindowsVolumes(
  keptMs = WINDOWS_LIST_KEPT_MS,
): Promise<ReadonlyArray<WindowsVolume>> {
  const now = performance.now();
  if (windowsVolumes !== null && now - windowsVolumes.at < keptMs) {
    return windowsVolumes.volumes;
  }
  const output = await runWindowsPowerShellQuery(
    WINDOWS_FIXED_DRIVES_SCRIPT,
    WINDOWS_QUERY_TIMEOUT_MS,
  );
  const volumes = parseWindowsVolumes(output ?? "");
  if (volumes.length > 0) windowsVolumes = { at: now, volumes };
  return volumes;
}

async function readWindowsDrives(
  home: string,
  listKeptMs?: number,
): Promise<ReadonlyArray<StorageDrive>> {
  const homeRoot = NodePath.win32.parse(home).root.toUpperCase();
  const roots = (await readWindowsVolumes(listKeptMs)).map((volume) => volume.root);
  const drive = (root: string, main: boolean) =>
    readDrive({ id: root, name: root.replace(/\\+$/u, ""), main });
  return mainFirst(
    await Promise.all([
      drive(homeRoot, true),
      ...roots.filter((root) => root !== homeRoot).map((root) => drive(root, false)),
    ]),
  );
}

/** `listKeptMs`: how old Windows' list of drives may be. */
export function readDrives(
  home = NodeOs.homedir(),
  listKeptMs?: number,
): Promise<ReadonlyArray<StorageDrive>> {
  switch (process.platform) {
    case "darwin":
      return readMacDrives(home);
    case "win32":
      return readWindowsDrives(home, listKeptMs);
    default:
      return readLinuxDrives(home);
  }
}

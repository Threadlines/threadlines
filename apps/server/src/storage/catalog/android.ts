// @effect-diagnostics nodeBuiltinImport:off
/** Android emulators, and the system images no emulator uses. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { StoragePart } from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import type { ProcessRow } from "../../diagnostics/ProcessDiagnostics.ts";
import type { FolderClearing } from "../folderClearing.ts";
import { combine } from "./cacheFolders.ts";
import {
  type ClearOutcome,
  type Collected,
  failedOutcome,
  localAppData,
  NOTHING,
  plural,
  type Sizes,
  skipped,
  type SourceItem,
  type SourceLine,
  type StorageHost,
  type StorageSource,
  stillThere,
  sumBytes,
} from "./source.ts";

const EMULATORS = "android-emulators";
const IMAGES = "android-images";
const TOOLS = "android-tools";

interface Emulator {
  readonly name: string;
  readonly title: string;
  readonly folder: string;
  /** Relative to the SDK, "system-images/android-37.0/google_apis/arm64-v8a". */
  readonly image: string | null;
}

interface SystemImage {
  readonly path: string;
  readonly relative: string;
  readonly title: string;
}

const emulatorKey = (emulator: Emulator) => `${EMULATORS}:${emulator.name}`;
const imageKey = (image: SystemImage) => `${IMAGES}:${image.relative}`;
const isOwn = (key: string) => key.startsWith(`${EMULATORS}:`) || key.startsWith(`${IMAGES}:`);

/** An emulator's name as the device list and the disk both spell it. */
export const deviceKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const text = (target: string) => NodeFs.readFile(target, "utf8").catch(() => null);
const setting = (config: string, name: RegExp) =>
  config
    .split(/\r?\n/u)
    .flatMap((line) => {
      const at = line.indexOf("=");
      return at > 0 && name.test(line.slice(0, at).trim()) ? [line.slice(at + 1).trim()] : [];
    })
    .at(0) ?? null;
const slashes = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/u, "");
const folders = (target: string) =>
  NodeFs.readdir(target, { withFileTypes: true }).then(
    (entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    () => [] as string[],
  );

/** `complete` is false when there may be one more, or one that can't be read. */
async function readEmulators(
  avdHome: string,
): Promise<{ readonly emulators: ReadonlyArray<Emulator>; readonly complete: boolean }> {
  const names = await NodeFs.readdir(avdHome).catch((cause: { code?: string }) =>
    cause.code === "ENOENT" ? [] : null,
  );
  if (names === null) return { emulators: [], complete: false };
  const emulators: Emulator[] = [];
  let complete = true;
  for (const file of names) {
    if (!file.endsWith(".ini")) continue;
    const name = file.slice(0, -".ini".length);
    const ini = await text(NodePath.join(avdHome, file));
    const folder = ini === null ? null : setting(ini, /^path$/u);
    if (!folder) {
      complete = false;
      continue;
    }
    const config = await text(NodePath.join(folder, "config.ini"));
    const image = config === null ? null : setting(config, /^image\.sysdir\.1$/u);
    emulators.push({
      name,
      title: (config && setting(config, /^avd\.ini\.displayname$/u)) || name.replaceAll("_", " "),
      folder,
      image: image ? slashes(image) : null,
    });
  }
  return { emulators, complete };
}

/** The images no emulator uses, or none when one of them could be using any. */
function unusedImages(
  images: ReadonlyArray<SystemImage>,
  { emulators, complete }: Awaited<ReturnType<typeof readEmulators>>,
): ReadonlyArray<SystemImage> {
  const used = new Set(emulators.map((emulator) => emulator.image));
  if (!complete || used.has(null)) return [];
  return images.filter((image) => !used.has(image.relative));
}

async function readImages(sdk: string): Promise<SystemImage[]> {
  const base = NodePath.join(sdk, "system-images");
  const images: SystemImage[] = [];
  for (const release of await folders(base)) {
    for (const tag of await folders(NodePath.join(base, release))) {
      for (const abi of await folders(NodePath.join(base, release, tag))) {
        const path = NodePath.join(base, release, tag, abi);
        if ((await text(NodePath.join(path, "source.properties"))) === null) continue;
        images.push({
          path,
          relative: `system-images/${release}/${tag}/${abi}`,
          title: `${release.replace(/^android-/u, "Android ")}, ${tag.replaceAll("_", " ")}`,
        });
      }
    }
  }
  return images;
}

/** Whether this emulator runs, by the names its programs are started with. */
export function emulatorRuns(
  rows: ReadonlyArray<Pick<ProcessRow, "command">>,
  emulator: Pick<Emulator, "name" | "folder">,
): boolean {
  const named = new RegExp(
    `(?:-avd\\s+"?|\\s"?@)${emulator.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?=["\\s]|$)`,
    "u",
  );
  return rows.some(
    ({ command }) =>
      /emulator|qemu-system/iu.test(command) &&
      (named.test(command) || command.includes(emulator.folder)),
  );
}

export function androidSource(deps: {
  readonly host: StorageHost;
  readonly clearing: FolderClearing;
  readonly processes: Effect.Effect<ReadonlyArray<
    Pick<ProcessRow, "pid" | "ppid" | "command">
  > | null>;
  /** `deviceKey` of each emulator a thread has open or is starting. Null when unknown. */
  readonly claimed: Effect.Effect<ReadonlySet<string> | null>;
}): StorageSource {
  const { host } = deps;
  const sdkFolders = [
    host.env.ANDROID_HOME,
    host.env.ANDROID_SDK_ROOT,
    host.platform === "win32"
      ? NodePath.join(localAppData(host), "Android", "Sdk")
      : host.platform === "darwin"
        ? NodePath.join(host.home, "Library", "Android", "sdk")
        : NodePath.join(host.home, "Android", "Sdk"),
  ].filter((folder): folder is string => !!folder && NodePath.isAbsolute(folder));
  const avdHome =
    host.env.ANDROID_AVD_HOME ||
    NodePath.join(host.env.ANDROID_USER_HOME || NodePath.join(host.home, ".android"), "avd");

  const collect = Effect.gen(function* () {
    const found = yield* Effect.promise(async () => {
      let sdk: string | null = null;
      for (const folder of sdkFolders) {
        if ((await folders(folder)).length > 0) {
          sdk = folder;
          break;
        }
      }
      const registered = await readEmulators(avdHome);
      return { sdk, registered, images: sdk ? await readImages(sdk) : [] };
    });
    const { sdk, images } = found;
    if (sdk === null && found.registered.emulators.length === 0) return NOTHING;
    const foundUnused = unusedImages(images, found.registered);
    /** Those the scan measured. One whose file names another folder by now is not among them. */
    const measured = (sizes: Sizes) =>
      found.registered.emulators.filter((one) => sizes.get(emulatorKey(one))?.path === one.folder);
    const foundKeys = new Set([
      ...found.registered.emulators.map(emulatorKey),
      ...images.map(imageKey),
    ]);

    const removeEmulator = (emulator: Emulator, bytes: number | null) =>
      Effect.gen(function* () {
        const rows = yield* deps.processes;
        const claimed = yield* deps.claimed;
        if (rows === null || claimed === null) {
          return skipped(`Could not check whether ${emulator.title} is running. Try again.`);
        }
        if (
          emulatorRuns(rows, emulator) ||
          claimed.has(deviceKey(emulator.name)) ||
          claimed.has(deviceKey(emulator.title))
        ) {
          return skipped(`${emulator.title} is running or a thread is using it. Close it first.`);
        }
        const looksRight = yield* Effect.promise(
          async () => (await text(NodePath.join(emulator.folder, "config.ini"))) !== null,
        );
        if (!looksRight || !emulator.folder.endsWith(".avd")) {
          return skipped(
            `${emulator.title} was left alone, because its folder isn't what Threadlines expects. You can delete it in Android Studio.`,
          );
        }
        const result = yield* deps.clearing.clear({
          root: NodePath.dirname(emulator.folder),
          name: NodePath.basename(emulator.folder),
        });
        if (result === "in-use") return skipped(`${emulator.title} is in use. Close it first.`);
        if (result === "not-safe") {
          return skipped(
            `${emulator.title} was left alone, because its folder leads somewhere else. You can delete it in Android Studio.`,
          );
        }
        yield* Effect.promise(() =>
          NodeFs.rm(NodePath.join(avdHome, `${emulator.name}.ini`), { force: true }).catch(
            () => undefined,
          ),
        );
        return { status: "done", freedBytes: bytes } satisfies ClearOutcome;
      });

    const removeImage = (image: SystemImage, bytes: number | null) =>
      Effect.gen(function* () {
        const rows = yield* deps.processes;
        if (rows === null) {
          return skipped("Could not check whether the Android SDK manager is running. Try again.");
        }
        if (rows.some(({ command }) => /sdkmanager|avdmanager/iu.test(command))) {
          return skipped("The Android SDK manager is running. Try again once it stops.");
        }
        const now = yield* Effect.promise(() => readEmulators(avdHome));
        if (unusedImages([image], now).length === 0) {
          return skipped(`An emulator uses ${image.title} now.`);
        }
        const result = yield* deps.clearing.clear({ root: sdk!, name: image.relative });
        if (result === "in-use") {
          return skipped(`${image.title} is in use. Close Android Studio and any emulator first.`);
        }
        if (result === "not-safe") {
          return failedOutcome(
            `${image.title} could not be deleted. You can delete it in Android Studio.`,
          );
        }
        return { status: "done", freedBytes: bytes } satisfies ClearOutcome;
      });

    return {
      requests: [
        ...found.registered.emulators.map((emulator) => ({
          key: emulatorKey(emulator),
          path: emulator.folder,
          count: "allocated" as const,
        })),
        ...images.map((image) => ({
          key: imageKey(image),
          path: image.path,
          count: "allocated" as const,
        })),
        ...(sdk
          ? [
              {
                key: TOOLS,
                path: sdk,
                count: "allocated" as const,
                skip: [NodePath.join(sdk, "system-images")],
              },
            ]
          : []),
      ],
      describe: (sizes) => {
        const emulators = measured(sizes);
        const unused = foundUnused.filter((image) => sizes.has(imageKey(image)));
        const measuredImages = images.filter((image) => sizes.has(imageKey(image)));
        const lines: SourceLine[] = [];
        const items: SourceItem[] = [];
        const line = (id: string, title: string, bytes: number | null, path: string) => {
          if (bytes === null || bytes > 0) {
            lines.push({
              id,
              category: "virtual",
              title,
              bytes,
              path,
              ...(bytes === null ? { note: "Could not read" } : {}),
            });
          }
        };
        const bytesOf = (key: string) => sizes.get(key)?.bytes ?? null;
        if (emulators.length > 0) {
          const parts: StoragePart[] = emulators.map((emulator) => ({
            id: emulator.name,
            title: emulator.title,
            bytes: bytesOf(emulatorKey(emulator)),
            selectable: true,
          }));
          const bytes = sumBytes(parts.map((part) => part.bytes));
          line(EMULATORS, "Android emulators", bytes, avdHome);
          items.push({
            item: {
              id: EMULATORS,
              group: "check",
              title: plural(emulators.length, "Android emulator"),
              detail: "Deleting one erases the apps and data inside it.",
              bytes,
              parts,
              action: {
                label: "Delete",
                destructive: true,
                confirm: {
                  title: "Delete Android emulators?",
                  text: "The apps, sign-ins and files inside them are gone for good.",
                },
              },
            },
            lineIds: [EMULATORS],
          });
        }
        if (measuredImages.length > 0) {
          line(
            IMAGES,
            "Android system images",
            sumBytes(measuredImages.map((image) => bytesOf(imageKey(image)))),
            sdk!,
          );
          if (unused.length > 0) {
            const parts = unused.map((image) => ({
              id: image.relative,
              title: image.title,
              bytes: bytesOf(imageKey(image)),
              selectable: true,
            }));
            items.push({
              item: {
                id: IMAGES,
                group: "check",
                title: "Android system images",
                detail: "No emulator uses these. A new emulator downloads the one it needs.",
                bytes: sumBytes(parts.map((part) => part.bytes)),
                parts,
                action: {
                  label: "Delete",
                  destructive: true,
                  confirm: {
                    title: "Delete unused Android system images?",
                    text: "Android Studio downloads one again when you create an emulator with it.",
                  },
                },
              },
              lineIds: [IMAGES],
            });
          }
        }
        if (sdk) line(TOOLS, "Android tools", bytesOf(TOOLS), sdk);
        const incomplete = [...sizes.keys()].some((key) => isOwn(key) && !foundKeys.has(key));
        return { lines, items, incomplete };
      },
      clear: ({ itemId, partIds, sizes, progress }) => {
        if (itemId !== EMULATORS && itemId !== IMAGES) return null;
        const wanted = (id: string) => partIds === null || partIds.has(id);
        return Effect.gen(function* () {
          const outcomes: ClearOutcome[] = [];
          const clearedPartIds: string[] = [];
          const targets =
            itemId === EMULATORS
              ? measured(sizes).map((emulator) => ({
                  id: emulator.name,
                  title: emulator.title,
                  remove: removeEmulator(emulator, sizes.get(emulatorKey(emulator))?.bytes ?? null),
                }))
              : foundUnused.map((image) => ({
                  id: image.relative,
                  title: image.title,
                  remove: removeImage(image, sizes.get(imageKey(image))?.bytes ?? null),
                }));
          for (const target of targets) {
            if (!wanted(target.id)) continue;
            yield* progress(`Deleting ${target.title}`);
            const outcome = yield* target.remove;
            if (outcome.status === "done") clearedPartIds.push(target.id);
            outcomes.push(outcome);
          }
          return {
            ...combine(outcomes),
            clearedPartIds,
            ...(clearedPartIds.length > 0 ? { sizes: yield* stillThere(sizes, isOwn) } : {}),
          };
        });
      },
    } satisfies Collected;
  });

  return { id: "android", collect };
}

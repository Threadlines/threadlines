// @effect-diagnostics nodeBuiltinImport:off
/** iPhone, iPad, Watch and TV simulators, by the system version they run. */
import type { StoragePart } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { combine } from "./cacheFolders.ts";
import {
  type ClearOutcome,
  NOTHING,
  plural,
  skipped,
  type StorageHost,
  type StorageSource,
  sumBytes,
} from "./source.ts";
import type { RunTool } from "./tools.ts";

const ITEM = "simulators";

const Devices = Schema.Struct({
  devices: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        udid: Schema.String,
        name: Schema.String,
        state: Schema.String,
        dataPathSize: Schema.optionalKey(Schema.Number),
      }),
    ),
  ),
});
const Runtimes = Schema.Record(
  Schema.String,
  Schema.Struct({
    identifier: Schema.String,
    runtimeIdentifier: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(Schema.String),
    sizeBytes: Schema.optionalKey(Schema.Number),
    deletable: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeDevices = Schema.decodeUnknownOption(Schema.fromJsonString(Devices));
const decodeRuntimes = Schema.decodeUnknownOption(Schema.fromJsonString(Runtimes));

export interface SimulatorSystem {
  /** "com.apple.CoreSimulator.SimRuntime.iOS-27-2" */
  readonly id: string;
  /** "iOS 27.2" */
  readonly title: string;
  readonly devices: ReadonlyArray<{
    readonly udid: string;
    readonly name: string;
    readonly shutDown: boolean;
    readonly bytes: number;
  }>;
  /** Downloads of this system that can go. */
  readonly images: ReadonlyArray<{ readonly identifier: string; readonly bytes: number }>;
}

export function readSimulators(
  devicesJson: string,
  runtimesJson: string,
): SimulatorSystem[] | null {
  const devices = decodeDevices(devicesJson);
  const runtimes = decodeRuntimes(runtimesJson);
  if (Option.isNone(devices) || Option.isNone(runtimes)) return null;
  const images = Object.values(runtimes.value);
  const ids = new Set([
    ...Object.keys(devices.value.devices),
    ...images.flatMap((image) => image.runtimeIdentifier ?? []),
  ]);
  return [...ids].flatMap((id) => {
    const name = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/u.exec(id);
    const system: SimulatorSystem = {
      id,
      title: name ? `${name[1]} ${name[2]!.replaceAll("-", ".")}` : id,
      devices: (devices.value.devices[id] ?? []).map((device) => ({
        udid: device.udid,
        name: device.name,
        shutDown: device.state === "Shutdown",
        bytes: device.dataPathSize ?? 0,
      })),
      images: images
        .filter((image) => image.runtimeIdentifier === id && image.deletable === true)
        .map((image) => ({ identifier: image.identifier, bytes: image.sizeBytes ?? 0 })),
    };
    return system.devices.length > 0 || system.images.length > 0 ? [system] : [];
  });
}

const sizeOf = (system: SimulatorSystem) =>
  sumBytes([...system.devices, ...system.images].map((entry) => entry.bytes)) ?? 0;

export function simulatorSource(deps: {
  readonly host: StorageHost;
  readonly run: RunTool;
  /** Ids of the simulators a thread has open or is starting. Null when unknown. */
  readonly claimed: Effect.Effect<ReadonlySet<string> | null>;
}): StorageSource {
  const read = Effect.gen(function* () {
    if (deps.host.platform !== "darwin") return null;
    // Without Xcode, `xcrun` opens a dialog that offers to install tools.
    const developer = yield* deps.run("/usr/bin/xcode-select", ["-p"]);
    if (!developer?.ok || !developer.stdout.includes(".app/")) return null;
    const [devices, runtimes] = yield* Effect.all(
      [
        deps.run("xcrun", ["simctl", "list", "-j", "devices"], { timeout: "1 minute" }),
        deps.run("xcrun", ["simctl", "runtime", "list", "-j"], { timeout: "1 minute" }),
      ],
      { concurrency: 2 },
    );
    if (!devices?.ok || !runtimes?.ok) return null;
    return readSimulators(devices.stdout, runtimes.stdout);
  });

  const remove = (system: SimulatorSystem) =>
    Effect.gen(function* () {
      const claimed = yield* deps.claimed;
      if (claimed === null)
        return skipped("Could not check which simulators are in use. Try again.");
      const inUse = system.devices.find(
        (device) => !device.shutDown || claimed.has(device.udid.toUpperCase()),
      );
      if (inUse)
        return skipped(
          `${inUse.name} (${system.title}) is running or a thread is using it. Close it first.`,
        );
      let freed = 0;
      const stoppedAt = (message: string): ClearOutcome => ({
        status: "failed",
        freedBytes: freed > 0 ? freed : null,
        message,
      });
      for (const device of system.devices) {
        const deleted = yield* deps.run("xcrun", ["simctl", "delete", device.udid], {
          timeout: "2 minutes",
        });
        if (deleted?.ok) freed += device.bytes;
        else {
          return stoppedAt(
            `${device.name} (${system.title}) could not be deleted. You can delete it in Xcode.`,
          );
        }
      }
      for (const image of system.images) {
        const deleted = yield* deps.run(
          "xcrun",
          ["simctl", "runtime", "delete", image.identifier],
          { timeout: "5 minutes" },
        );
        if (deleted?.ok) freed += image.bytes;
        else {
          return stoppedAt(`${system.title} could not be deleted. You can delete it in Xcode.`);
        }
      }
      return { status: "done", freedBytes: freed } satisfies ClearOutcome;
    });

  return {
    id: ITEM,
    collect: read.pipe(
      Effect.map((systems) => {
        if (systems === null || systems.length === 0) return NOTHING;
        const bytes = sumBytes(systems.map(sizeOf));
        return {
          // simctl has the sizes.
          requests: [],
          describe: () => {
            const parts: StoragePart[] = systems.map((system) => ({
              id: system.id,
              title:
                system.devices.length > 0
                  ? `${system.title}, ${plural(system.devices.length, "simulator")}`
                  : system.title,
              bytes: sizeOf(system),
              selectable: true,
            }));
            return {
              lines: [{ id: ITEM, category: "virtual", title: "Apple simulators", bytes }],
              items: [
                {
                  item: {
                    id: ITEM,
                    group: "check",
                    title: "Apple simulators",
                    detail:
                      "Apps and data in these simulators are lost. Xcode can download the runtimes again.",
                    bytes,
                    parts,
                    action: {
                      label: "Delete",
                      destructive: true,
                      confirm: {
                        title: "Delete Apple simulators?",
                        text: "This deletes the simulators, their apps and data, and the runtimes they use. Xcode can download the runtimes again.",
                      },
                    },
                  },
                  lineIds: [ITEM],
                },
              ],
            };
          },
          clear: ({ itemId, partIds, progress }) => {
            if (itemId !== ITEM) return null;
            return Effect.gen(function* () {
              const outcomes: ClearOutcome[] = [];
              const clearedPartIds: string[] = [];
              for (const system of systems) {
                if (partIds !== null && !partIds.has(system.id)) continue;
                yield* progress(`Deleting ${system.title}`);
                const outcome = yield* remove(system);
                if (outcome.status === "done") clearedPartIds.push(system.id);
                outcomes.push(outcome);
              }
              return { ...combine(outcomes), clearedPartIds };
            });
          },
        };
      }),
    ),
  };
}

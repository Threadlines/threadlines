import type { EnvironmentId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { FleetComputer } from "./fleet.logic";
import type { FleetDirectoryEntry } from "./fleetLinks.logic";
import { describeFleetComputerMenu } from "./useFleetComputerMenu";

function entry(kind: FleetDirectoryEntry["kind"]): FleetDirectoryEntry {
  return {
    key: `env-${kind}`,
    kind,
    environmentId: `env-${kind}` as EnvironmentId,
    label: "Wilfredo",
    displayLabel: "Wilfredo",
  } as FleetDirectoryEntry;
}

const labels = (items: ReturnType<typeof describeFleetComputerMenu>) =>
  items.map((item) => `${item.label}${item.disabled ? " (off)" : ""}`);

describe("describeFleetComputerMenu", () => {
  it("offers Rename for computers this app reaches, off while one can't take a name", () => {
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "computer", entry: entry("saved") },
          canRename: true,
          connection: "disconnect",
        }),
      ),
    ).toEqual(["Open", "Rename…", "Disconnect"]);
    // This computer is never disconnected. Offline, or a version too old for
    // names: Rename is still there, so it can be found.
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "computer", entry: entry("this") },
          canRename: false,
          connection: "disconnect",
        }),
      ),
    ).toEqual(["Open", "Rename… (off)"]);
    // Linked through another computer: renamed where it is reached.
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "computer", entry: entry("linked") },
          canRename: true,
          connection: "disconnect",
        }),
      ),
    ).toEqual(["Open"]);
  });

  it("offers Connect in place of Disconnect once the user disconnected it", () => {
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "computer", entry: entry("saved") },
          canRename: false,
          connection: "connect",
        }),
      ),
    ).toEqual(["Open", "Rename… (off)", "Connect"]);
  });

  it("offers neither while a pairing waits to be allowed", () => {
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "computer", entry: entry("saved") },
          canRename: false,
          connection: null,
        }),
      ),
    ).toEqual(["Open", "Rename… (off)"]);
  });

  it("renames a phone on the map, or opens its Connections settings", () => {
    const phone = { id: "device:session-1", kind: "device", label: "iPhone" } as FleetComputer;
    expect(
      labels(
        describeFleetComputerMenu({
          target: { kind: "device", computer: phone },
          canRename: true,
          connection: "disconnect",
        }),
      ),
    ).toEqual(["Rename…", "Connections settings"]);
  });
});

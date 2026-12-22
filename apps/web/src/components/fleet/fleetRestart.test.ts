import type { FleetUpdateStatus } from "@threadlines/contracts";
import { expect, it } from "vite-plus/test";
import { restartMessage, restartResolved } from "./fleetRestart";

const pending = { startedAt: 0, requestId: "new", version: "2" };
const status: FleetUpdateStatus = {
  desktop: {
    currentVersion: "2",
    channel: "latest",
    version: null,
    offerId: null,
    stage: "current",
    percent: null,
    downloadedAt: null,
    error: null,
  },
  allowed: true,
  blockers: [],
  lastRestart: { requestId: "new", version: "2", outcome: "verified" },
};

it("waits across a lost connection and gives recovery steps after two minutes", () => {
  expect(restartMessage(null, pending, 95_000, "Mac")).toContain("Waiting for Mac");
  expect(restartMessage(null, pending, 120_000, "Mac")).toContain("Couldn't confirm the update");
  expect(restartMessage(null, pending, 120_000, "Mac")).toContain("open Threadlines there");
});

it("needs the same receipt and running version, including after a sleeping phone reconnects", () => {
  for (const requestId of ["old", "new"]) {
    const current = { ...status, lastRestart: { ...status.lastRestart!, requestId } };
    const text = restartMessage(current, pending, 95_000, "Mac");
    if (requestId === "old") expect(text).toContain("Mac is running Threadlines 2.");
    else expect(text).toBe("Updated to 2.");
  }
  expect(
    restartMessage(
      { ...status, desktop: { ...status.desktop!, currentVersion: "1" } },
      pending,
      95_000,
      "Mac",
    ),
  ).not.toBe("Updated to 2.");
  expect(
    restartMessage(
      { ...status, lastRestart: { ...status.lastRestart!, outcome: "unconfirmed" } },
      pending,
      95_000,
      "Mac",
    ),
  ).toContain("Couldn't confirm");
  const missing = {
    ...status,
    desktop: { ...status.desktop!, currentVersion: "1" },
    lastRestart: null,
  };
  expect(restartResolved(missing, pending, 121_000)).toBe(true);
  expect(restartResolved(null, pending, 121_000)).toBe(false);
  expect(restartResolved({ ...status, lastRestart: null }, pending, 1000)).toBe(true);
  expect(restartMessage(status, null, 95_000, "Mac")).toBe("Updated to 2.");
});

it("drops an unconfirmed update once the computer runs a newer version", () => {
  const message = (currentVersion: string) =>
    restartMessage(
      {
        ...status,
        desktop: { ...status.desktop!, currentVersion },
        lastRestart: {
          requestId: "old",
          version: "0.15.1-nightly.20261220.485",
          outcome: "unconfirmed",
        },
      },
      null,
      95_000,
      "Mac",
    );
  expect(message("0.15.1-nightly.20261219.480")).toContain("Couldn't confirm the update");
  expect(message("0.15.3-nightly.20261222.498")).toBeNull();
});

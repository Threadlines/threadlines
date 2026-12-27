import { describe, expect, it } from "vite-plus/test";

import { describeComputerStall } from "./computerStall.ts";

describe("describeComputerStall", () => {
  const desktop = { name: "Work Desktop", thisComputer: false, startedAt: "3:14 PM" };

  it("says when a Windows computer was overloaded, and how busy its CPU was", () => {
    const stall = { id: "run-1", durationMs: 5_112, agoMs: 0, cpuBusyPercent: 98 };
    expect(describeComputerStall({ ...stall, cause: "overloaded" }, desktop)).toEqual({
      title: "Work Desktop froze for 5s at 3:14 PM",
      description: "Its CPU was overloaded (98% busy).",
    });
    expect(
      describeComputerStall({ ...stall, cause: "busy", databaseMs: 4_900 }, desktop).description,
    ).toBe(
      "It was busy with its database, so it couldn't answer. The computer was under heavy load too (98% busy).",
    );
  });
});

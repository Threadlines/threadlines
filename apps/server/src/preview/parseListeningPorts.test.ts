import { describe, expect, it } from "vite-plus/test";

import {
  parseListeningPorts,
  parseWindowsNetstatPortNumbers,
  parseWindowsNetstatPorts,
  parseWindowsTasklistCsv,
} from "./parseListeningPorts.ts";

describe("parseListeningPorts", () => {
  it("pairs each address with the process it was listed under", () => {
    const output = ["p123", "cnode", "n*:5173", "p456", "cPython", "n127.0.0.1:8000"].join("\n");

    // Sorted by port, so the lowest listener is first regardless of lsof order.
    expect(parseListeningPorts(output)).toEqual([
      { port: 5173, processName: "node", pid: 123, probeHost: "127.0.0.1" },
      { port: 8000, processName: "Python", pid: 456, probeHost: "127.0.0.1" },
    ]);
  });

  it("collapses a port listed once per address family, preferring IPv4", () => {
    const output = ["p1", "cnode", "n[::1]:3000", "n*:3000"].join("\n");

    expect(parseListeningPorts(output)).toEqual([
      { port: 3000, processName: "node", pid: 1, probeHost: "127.0.0.1" },
    ]);
  });

  it("keeps the IPv6 loopback for a listener bound only to ::1", () => {
    // Node resolving "localhost" to ::1 produces exactly this: a dev server
    // that refuses 127.0.0.1 but serves [::1] fine.
    const output = ["p1", "cnode", "n[::1]:4321"].join("\n");

    expect(parseListeningPorts(output)).toEqual([
      { port: 4321, processName: "node", pid: 1, probeHost: "::1" },
    ]);
  });

  it("ignores addresses this machine's browser cannot reach", () => {
    const output = ["p1", "cnode", "n192.168.1.50:9999", "n*:3000"].join("\n");

    expect(parseListeningPorts(output).map((entry) => entry.port)).toEqual([3000]);
  });

  it("ignores established connections, which are not listeners", () => {
    const output = ["p1", "cnode", "n127.0.0.1:5173->127.0.0.1:62000"].join("\n");

    expect(parseListeningPorts(output)).toEqual([]);
  });

  it("does not attribute a port to the previous process when the command is missing", () => {
    const output = ["p1", "cnode", "n*:3000", "p2", "n*:4000"].join("\n");

    expect(parseListeningPorts(output)).toEqual([
      { port: 3000, processName: "node", pid: 1, probeHost: "127.0.0.1" },
      { port: 4000, processName: "", pid: 2, probeHost: "127.0.0.1" },
    ]);
  });
});

describe("parseWindowsNetstatPorts", () => {
  const sample = [
    "",
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       1234",
    "  TCP    [::]:5173              [::]:0                 LISTENING       1234",
    "  TCP    [::1]:4321             [::]:0                 LISTENING       5678",
    "  TCP    192.168.1.20:9000      0.0.0.0:0              LISTENING       9000",
    "  TCP    127.0.0.1:5173         127.0.0.1:61234        ESTABLISHED     1234",
    "  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       7777",
  ].join("\r\n");

  it("parses listening loopback addresses, prefers IPv4, and attaches process names", () => {
    const names = parseWindowsTasklistCsv(
      '"node.exe","1234","Console","1","45,000 K"\r\n"python.exe","7777","Console","1","12,000 K"\r\n',
    );
    expect(parseWindowsNetstatPorts(sample, names)).toEqual([
      { port: 4321, processName: "", pid: 5678, probeHost: "::1" },
      { port: 5173, processName: "node", pid: 1234, probeHost: "127.0.0.1" },
      { port: 8080, processName: "python", pid: 7777, probeHost: "127.0.0.1" },
    ]);
  });

  it("filters listening port numbers by PID set for device tool exclusion", () => {
    expect(parseWindowsNetstatPortNumbers(sample, new Set([5678, 9000]))).toEqual([4321, 9000]);
  });

  it("detects IPv4 and IPv6 listeners on non-English Windows locales", () => {
    const localized = [
      "  TCP    127.0.0.1:3000         0.0.0.0:0              ABHÖREN         1111",
      "  TCP    [::1]:4000             [::]:0                 ESCUCHANDO      2222",
      "  TCP    127.0.0.1:3000         127.0.0.1:50000        HERGESTELLT     1111",
      "  TCP    127.0.0.1:5000         0.0.0.0:0              BOUND           3333",
    ].join("\r\n");
    expect(parseWindowsNetstatPorts(localized)).toEqual([
      { port: 3000, processName: "", pid: 1111, probeHost: "127.0.0.1" },
      { port: 4000, processName: "", pid: 2222, probeHost: "::1" },
    ]);
    expect(parseWindowsNetstatPortNumbers(localized, new Set([2222]))).toEqual([4000]);
  });
});

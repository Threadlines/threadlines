import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeLocalServers, NEGATIVE_PROBE_CACHE_MS, PROBE_CACHE_MS } from "./LocalServers.ts";

const lsofOutput = (entries: ReadonlyArray<{ pid: number; command: string; port: number }>) =>
  entries.map((entry) => `p${entry.pid}\nc${entry.command}\nn127.0.0.1:${entry.port}`).join("\n");

describe("LocalServers", () => {
  it.effect("excludes Threadlines' own port from discovered servers", () =>
    Effect.gen(function* () {
      const probed: number[] = [];
      const servers = yield* makeLocalServers({
        ownPort: 3773,
        readSockets: async () =>
          lsofOutput([
            { pid: 100, command: "node", port: 3773 },
            { pid: 101, command: "vite", port: 5173 },
          ]),
        findDevicePids: async () => new Set(),
        probe: async (port) => {
          probed.push(port);
          return { title: `App ${port}` };
        },
      });

      const found = yield* servers.scan();
      assert.deepStrictEqual(probed, [5173]);
      assert.deepStrictEqual(found, [
        { port: 5173, processName: "vite", pid: 101, title: "App 5173" },
      ]);
    }),
  );

  it.effect("expires cached negative and positive probes even under frequent polling", () =>
    Effect.gen(function* () {
      let now = 1_000;
      let ready = false;
      let title = "Initial";
      let probeCalls = 0;

      const servers = yield* makeLocalServers({
        ownPort: -1,
        now: () => now,
        readSockets: async () => lsofOutput([{ pid: 200, command: "next", port: 3000 }]),
        findDevicePids: async () => new Set(),
        probe: async () => {
          probeCalls += 1;
          return ready ? { title } : null;
        },
      });

      // First probe fails during cold start.
      assert.deepStrictEqual(yield* servers.scan(), []);
      assert.strictEqual(probeCalls, 1);

      // Polling again inside NEGATIVE_PROBE_CACHE_MS hits cache without extending TTL.
      now += 3_000;
      ready = true;
      assert.deepStrictEqual(yield* servers.scan(), []);
      assert.strictEqual(probeCalls, 1);

      // Once NEGATIVE_PROBE_CACHE_MS elapses from the original probe, it re-probes and appears.
      now += NEGATIVE_PROBE_CACHE_MS - 2_500;
      assert.deepStrictEqual(yield* servers.scan(), [
        { port: 3000, processName: "next", pid: 200, title: "Initial" },
      ]);
      assert.strictEqual(probeCalls, 2);

      // Repeated 4-second polls do not freeze the positive probe forever.
      title = "Updated";
      for (let step = 0; step < 6; step += 1) {
        now += 4_000;
        const result = yield* servers.scan();
        assert.strictEqual(result[0]?.title, "Initial");
      }
      assert.strictEqual(probeCalls, 2);

      now += PROBE_CACHE_MS;
      const refreshed = yield* servers.scan();
      assert.strictEqual(refreshed[0]?.title, "Updated");
      assert.strictEqual(probeCalls, 3);
    }),
  );
});

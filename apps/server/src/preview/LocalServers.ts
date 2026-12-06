/**
 * Web servers currently listening on this machine.
 *
 * Discovered rather than configured: the point is to answer "what is running
 * right now" without the user knowing a port number. Asked of the server
 * rather than the desktop because these are the agent's servers: a thread's
 * browser may run on another computer, and its `localhost` comes here through
 * the loopback tunnel, so the list it offers has to be this machine's.
 */

import type { PreviewLocalServer } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { findDeviceToolProcessIds } from "./deviceToolPorts.ts";
import {
  parseListeningPorts,
  readListeningSockets,
  type ListeningPort,
} from "./parseListeningPorts.ts";
import { probeHttpServer } from "./probeHttpServer.ts";

/**
 * How long a successful probe result stands. Long enough that a stable server
 * is not re-fetched on every poll, short enough that restarting one on the same
 * port updates its title within a few seconds.
 */
export const PROBE_CACHE_MS = 30_000;
/**
 * Negative probes expire quickly so a cold-starting dev server that timed out
 * on its first probe shows up on a later scan rather than staying hidden.
 */
export const NEGATIVE_PROBE_CACHE_MS = 5_000;

export class LocalServers extends Context.Service<
  LocalServers,
  { readonly scan: () => Effect.Effect<ReadonlyArray<PreviewLocalServer>> }
>()("@threadlines/server/preview/LocalServers") {}

export interface MakeLocalServersOptions {
  readonly ownPort?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly readSockets?: (() => Promise<string | null>) | undefined;
  readonly findDevicePids?: (() => Promise<ReadonlySet<number> | null>) | undefined;
  readonly probe?:
    | ((port: number, host: string) => Promise<{ title: string | null } | null>)
    | undefined;
}

export const makeLocalServers = (options: MakeLocalServersOptions = {}) =>
  Effect.sync(() => {
    const nowFn = options.now ?? (() => Date.now());
    const readSockets = options.readSockets ?? readListeningSockets;
    const findDevicePids = options.findDevicePids ?? findDeviceToolProcessIds;
    const probe = options.probe ?? probeHttpServer;
    // Keyed by port and pid together: a different process on the same port is a
    // different server, and should not inherit the previous one's answer.
    const probeCache = new Map<string, { at: number; result: { title: string | null } | null }>();

    const isFresh = (entry: { at: number; result: { title: string | null } | null }, now: number) =>
      now - entry.at < (entry.result === null ? NEGATIVE_PROBE_CACHE_MS : PROBE_CACHE_MS);

    const probeAll = async (ports: ReadonlyArray<ListeningPort>) => {
      const now = nowFn();
      const results = await Promise.all(
        ports.map(async (entry) => {
          const key = `${entry.port}:${entry.pid}`;
          const cached = probeCache.get(key);
          let result: { title: string | null } | null;
          if (cached !== undefined && isFresh(cached, now)) {
            result = cached.result;
          } else {
            result = await probe(entry.port, entry.probeHost);
            probeCache.set(key, { at: now, result });
          }
          return result === null
            ? null
            : {
                port: entry.port,
                processName: entry.processName,
                pid: entry.pid,
                title: result.title,
              };
        }),
      );
      for (const [key, value] of probeCache) {
        if (!isFresh(value, now)) {
          probeCache.delete(key);
        }
      }
      return results.filter((entry) => entry !== null);
    };

    return LocalServers.of({
      scan: Effect.fn("LocalServers.scan")(function* () {
        // Never fails the caller: an empty list renders as "nothing running",
        // which is the truth whether lsof is missing or genuinely found nothing.
        return yield* Effect.promise(async () => {
          const [output, devicePids] = await Promise.all([readSockets(), findDevicePids()]);
          // Exclude Threadlines' own server port and device tool ports: the
          // tunnel refuses both, and opening Threadlines inside its own browser
          // panel nests the app inside itself.
          const listeners = parseListeningPorts(output ?? "").filter(
            (entry) => entry.port !== options.ownPort && devicePids?.has(entry.pid) !== true,
          );
          return await probeAll(listeners);
        });
      }),
    });
  }).pipe(Effect.withSpan("LocalServers.make"));

export const make = Effect.gen(function* LocalServersMake() {
  const config = yield* ServerConfig;
  return yield* makeLocalServers({ ownPort: config.port });
});

export const layer = Layer.effect(LocalServers, make);

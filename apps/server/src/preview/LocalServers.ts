/**
 * Web servers currently listening on this machine.
 *
 * Discovered rather than configured: the point is to answer "what is running
 * right now" without the user knowing a port number. Asked of the server
 * rather than the desktop because these are the agent's servers: a thread's
 * browser may run on another computer, and its `localhost` comes here through
 * the loopback tunnel, so the list it offers has to be this machine's.
 */

import type { PreviewLocalServer, ThreadId } from "@threadlines/contracts";
import { listProcessTreesAsync } from "@threadlines/shared/processTree";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../config.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { TerminalManagerShape } from "../terminal/Services/Manager.ts";
import { findDeviceToolProcessIds, getOwnDeviceToolPorts } from "./deviceToolPorts.ts";
import {
  parseListeningPorts,
  readListeningPorts,
  type ListeningPort,
} from "./parseListeningPorts.ts";
import { probeHttpServer } from "./probeHttpServer.ts";
import {
  rankLocalServers,
  readProcessCwds,
  type LocalServerScanContext,
  type LocalServerWorktreeEntry,
} from "./processCwd.ts";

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
  {
    readonly scan: (
      context?: LocalServerScanContext,
    ) => Effect.Effect<ReadonlyArray<PreviewLocalServer>>;
  }
>()("@threadlines/server/preview/LocalServers") {}

export interface MakeLocalServersOptions {
  readonly ownPort?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly readSockets?: (() => Promise<string | null>) | undefined;
  readonly readPorts?: (() => Promise<ReadonlyArray<ListeningPort> | null>) | undefined;
  readonly readCwds?:
    | ((pids: ReadonlyArray<number>) => Promise<ReadonlyMap<number, string>>)
    | undefined;
  readonly findDevicePids?: (() => Promise<ReadonlySet<number> | null>) | undefined;
  readonly getOwnDevicePorts?: (() => ReadonlySet<number>) | undefined;
  readonly probe?:
    | ((port: number, host: string) => Promise<{ title: string | null } | null>)
    | undefined;
}

export const makeLocalServers = (options: MakeLocalServersOptions = {}) =>
  Effect.sync(() => {
    const nowFn = options.now ?? (() => Date.now());
    const readPorts: () => Promise<ReadonlyArray<ListeningPort> | null> =
      options.readPorts ??
      (options.readSockets !== undefined
        ? async () => {
            const output = await options.readSockets!();
            return output === null ? null : parseListeningPorts(output);
          }
        : readListeningPorts);
    const readCwds = options.readCwds ?? readProcessCwds;
    const findDevicePids = options.findDevicePids ?? findDeviceToolProcessIds;
    const getOwnDevicePorts = options.getOwnDevicePorts ?? getOwnDeviceToolPorts;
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
      scan: Effect.fn("LocalServers.scan")(function* (context?: LocalServerScanContext) {
        // Never fails the caller: an empty list renders as "nothing running",
        // which is the truth whether lsof/netstat is missing or genuinely found nothing.
        return yield* Effect.promise(async () => {
          const [rawListeners, devicePids] = await Promise.all([readPorts(), findDevicePids()]);
          // Fail closed when device tool ownership cannot be determined so device
          // control ports are never probed or advertised.
          if (rawListeners === null || devicePids === null) {
            return [];
          }
          const ownDevicePorts = getOwnDevicePorts();
          // Exclude Threadlines' own server port and device tool ports: the
          // tunnel refuses both, and opening Threadlines inside its own browser
          // panel nests the app inside itself.
          const listeners = rawListeners.filter(
            (entry) =>
              entry.port !== options.ownPort &&
              !ownDevicePorts.has(entry.port) &&
              !devicePids.has(entry.pid),
          );
          const servers = await probeAll(listeners);
          if (context === undefined || servers.length === 0) {
            return servers;
          }
          const cwds = await readCwds(servers.map((server) => server.pid));
          return rankLocalServers(servers, context, cwds);
        });
      }),
    });
  }).pipe(Effect.withSpan("LocalServers.make"));

/**
 * Resolves worktree, branch, and terminal process tree context for one thread
 * so `LocalServers.scan` can rank matching dev servers first.
 */
export const resolveLocalServerScanContext = (input: {
  readonly threadId: ThreadId;
  readonly snapshots: Option.Option<
    Pick<
      ProjectionSnapshotQueryShape,
      "getThreadShellById" | "getProjectShellById" | "listThreadShells"
    >
  >;
  readonly terminalManager?: Option.Option<Pick<TerminalManagerShape, "listShells">>;
}): Effect.Effect<LocalServerScanContext | undefined> =>
  Effect.gen(function* () {
    if (Option.isNone(input.snapshots)) return undefined;
    const thread = yield* input.snapshots.value.getThreadShellById(input.threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (thread === undefined) return undefined;

    const project = yield* input.snapshots.value.getProjectShellById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

    const threadCwd = resolveThreadWorkingCwd({
      projectCwd: project?.workspaceRoot,
      projectKind: project?.kind,
      threadId: thread.id,
      worktreePath: thread.worktreePath,
      effectiveCwd: thread.effectiveCwd,
    });
    const threadBranch = thread.branch ?? null;

    const seenPaths = new Set<string>();
    const projectWorktrees: LocalServerWorktreeEntry[] = [];
    const addWorktree = (path: string | null | undefined, branch: string | null) => {
      if (path === undefined || path === null || path.trim() === "") return;
      if (seenPaths.has(path)) return;
      seenPaths.add(path);
      projectWorktrees.push({ path, branch });
    };
    if (project?.kind === "general-chat") {
      // Each general chat has its own scratch folder; never match servers in
      // other general chats or in the shared parent directory.
      addWorktree(threadCwd, null);
    } else {
      const projectThreads = yield* input.snapshots.value
        .listThreadShells({ projectIds: [thread.projectId] })
        .pipe(Effect.orElseSucceed(() => []));
      for (const sibling of projectThreads) {
        const cwd = resolveThreadWorkingCwd({
          projectCwd: project?.workspaceRoot,
          worktreePath: sibling.worktreePath,
          effectiveCwd: sibling.effectiveCwd,
        });
        addWorktree(cwd, sibling.branch ?? null);
      }
      if (project?.workspaceRoot !== undefined) {
        addWorktree(project.workspaceRoot, null);
      }
    }

    let threadTerminalPids: ReadonlySet<number> | undefined;
    const terminals = input.terminalManager ?? Option.none();
    if (Option.isSome(terminals)) {
      const shells = yield* terminals.value.listShells.pipe(Effect.orElseSucceed(() => []));
      const threadShellPids = shells
        .filter((shell) => shell.threadId === input.threadId)
        .map((shell) => shell.pid);
      if (threadShellPids.length > 0) {
        const tree = yield* Effect.promise(() =>
          listProcessTreesAsync(threadShellPids, 1_500).catch(() => null),
        );
        threadTerminalPids = new Set(tree && tree.length > 0 ? tree : threadShellPids);
      }
    }

    return {
      threadCwd,
      threadBranch,
      ...(threadTerminalPids === undefined ? {} : { threadTerminalPids }),
      projectWorktrees,
    } satisfies LocalServerScanContext;
  });

export const make = Effect.gen(function* LocalServersMake() {
  const config = yield* ServerConfig;
  return yield* makeLocalServers({ ownPort: config.port });
});

export const layer = Layer.effect(LocalServers, make);

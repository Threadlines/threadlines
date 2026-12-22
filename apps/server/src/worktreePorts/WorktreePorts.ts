/**
 * WorktreePorts - gives every worktree ten ports of its own, so two threads can
 * run the same app at once, and says which variables hand them to the commands
 * that run there.
 *
 * It goes by folder: a command gets the ports of the worktree it runs in,
 * whichever thread, terminal or check starts it. The main checkout has none, so
 * an app keeps its usual port there.
 *
 * @module WorktreePorts
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { type ProjectId, WorktreeVariables } from "@threadlines/contracts";
import { NetService } from "@threadlines/shared/Net";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import {
  WORKTREE_PORT_COUNT,
  worktreeEnvironment,
  worktreePortsInstruction,
} from "@threadlines/shared/worktreeVariables";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { findLinkedWorktree, type LinkedWorktree } from "./linkedWorktree.ts";

/**
 * Above the ports apps pick for themselves and below the ones systems hand out
 * for outgoing connections (from 32768 on Linux, 49152 on macOS and Windows).
 */
const FIRST_BLOCK_PORT = 20_000;
const BLOCK_COUNT = 1_000;
/** MongoDB's port is in range, and a stopped database doesn't show as taken. */
const SKIPPED_PORTS = new Set([27_017]);

export interface WorktreeCommandPlace {
  readonly cwd: string;
  /** The project the command is for, when known. Otherwise the worktree's main checkout says. */
  readonly projectId?: ProjectId | undefined;
  readonly projectRoot?: string | undefined;
}

export interface WorktreeAgentSetup {
  readonly environment: Record<string, string>;
  readonly instruction: string;
}

export interface WorktreePortsShape {
  /** The first of the ports the worktree at `cwd` has. Null outside a worktree. */
  readonly firstPort: (cwd: string) => Effect.Effect<number | null>;
  /** The variables a command there gets. None outside a worktree. Never fails. */
  readonly environmentFor: (place: WorktreeCommandPlace) => Effect.Effect<Record<string, string>>;
  /**
   * The same, and what to tell an agent that starts there. Null outside a
   * worktree. `portsOnly` leaves the project's own variables out.
   */
  readonly agentSetupFor: (
    place: WorktreeCommandPlace & { readonly portsOnly?: boolean },
  ) => Effect.Effect<WorktreeAgentSetup | null>;
  /** Gives a deleted worktree's ports back. */
  readonly release: (worktreePath: string) => Effect.Effect<void>;
}

export class WorktreePorts extends Context.Service<WorktreePorts, WorktreePortsShape>()(
  "threadlines/worktreePorts/WorktreePorts",
) {}

/** Spreads worktrees out, so a deleted one's ports aren't the next one's right away. */
function startingBlock(path: string): number {
  let hash = 0;
  for (const char of path) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % BLOCK_COUNT;
}

const blockPorts = (firstPort: number) =>
  Array.from({ length: WORKTREE_PORT_COUNT }, (_, offset) => firstPort + offset);

const decodeVariables = Schema.decodeUnknownOption(Schema.fromJsonString(WorktreeVariables));

export const makeWorktreePorts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const net = yield* NetService;
  const allocating = yield* Semaphore.make(1);

  /**
   * A listener on every address doesn't stop a bind to one, so both are asked.
   * `localhost` is often the IPv6 address alone.
   */
  const isInUse = (port: number) =>
    Effect.all(
      [
        net.hasActiveListener(port, "127.0.0.1"),
        net.hasActiveListener(port, "::1"),
        Effect.map(net.canListenOnHost(port, "127.0.0.1"), (free) => !free),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((signs) => signs.includes(true)));

  const savedPort = (root: string) =>
    sql<{ readonly firstPort: number }>`
      SELECT first_port AS "firstPort" FROM worktree_port_blocks WHERE worktree_path = ${root}
    `.pipe(Effect.map((rows) => rows[0]?.firstPort ?? null));

  const freeBlock = (root: string) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly firstPort: number }>`
        SELECT first_port AS "firstPort" FROM worktree_port_blocks
      `;
      const taken = new Set(rows.map((row) => row.firstPort));
      const start = startingBlock(root);
      for (let step = 0; step < BLOCK_COUNT; step += 1) {
        const firstPort = FIRST_BLOCK_PORT + ((start + step) % BLOCK_COUNT) * WORKTREE_PORT_COUNT;
        if (taken.has(firstPort)) continue;
        const ports = blockPorts(firstPort);
        if (ports.some((port) => SKIPPED_PORTS.has(port))) continue;
        const inUse = yield* Effect.forEach(ports, isInUse, { concurrency: "unbounded" });
        if (!inUse.includes(true)) return firstPort;
      }
      return null;
    });

  /** Worktrees deleted outside Threadlines keep their row until the ports run out. */
  const forgetMissingWorktrees = Effect.gen(function* () {
    const rows = yield* sql<{ readonly path: string }>`
      SELECT worktree_path AS "path" FROM worktree_port_blocks
    `;
    yield* Effect.forEach(rows, ({ path }) =>
      Effect.promise(() =>
        NodeFs.stat(path).then(
          () => true,
          (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
        ),
      ).pipe(
        Effect.flatMap((there) =>
          there
            ? Effect.void
            : Effect.asVoid(sql`DELETE FROM worktree_port_blocks WHERE worktree_path = ${path}`),
        ),
      ),
    );
  });

  const portOf = (root: string) =>
    Effect.gen(function* () {
      const saved = yield* savedPort(root);
      if (saved !== null) return saved;
      return yield* allocating.withPermits(1)(
        Effect.gen(function* () {
          const savedMeanwhile = yield* savedPort(root);
          if (savedMeanwhile !== null) return savedMeanwhile;
          let firstPort = yield* freeBlock(root);
          if (firstPort === null) {
            yield* forgetMissingWorktrees;
            firstPort = yield* freeBlock(root);
          }
          if (firstPort === null) return null;
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO worktree_port_blocks (worktree_path, first_port, created_at)
            VALUES (${root}, ${firstPort}, ${createdAt})
          `;
          return firstPort;
        }),
      );
    });

  const variablesFor = (place: WorktreeCommandPlace, worktree: LinkedWorktree) =>
    Effect.gen(function* () {
      if (place.projectId !== undefined) {
        const rows = yield* sql<{ readonly json: string }>`
          SELECT worktree_variables_json AS "json" FROM projection_projects
          WHERE project_id = ${place.projectId}
        `;
        return rows[0]?.json;
      }
      const projects = yield* sql<{ readonly root: string; readonly json: string }>`
        SELECT workspace_root AS "root", worktree_variables_json AS "json"
        FROM projection_projects
        WHERE deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
      `;
      const { projectRoot } = place;
      const { mainCheckout } = worktree;
      const named =
        projectRoot === undefined
          ? undefined
          : projects.find((project) => areFilesystemPathsEqual(project.root, projectRoot));
      if (named !== undefined || mainCheckout === null) return named?.json;
      const inRepository = [];
      for (const project of projects) {
        const root = yield* Effect.promise(() =>
          NodeFs.realpath(project.root).catch(() => project.root),
        );
        if (areFilesystemPathsEqual(root, mainCheckout)) return project.json;
        if (isWorkspacePathAtOrInside(root, mainCheckout)) inRepository.push(project);
      }
      // With several in subfolders, nothing says which one the command is for.
      return inRepository.length === 1 ? inRepository[0]?.json : undefined;
    }).pipe(
      Effect.map((json) =>
        json === undefined ? [] : Option.getOrElse(decodeVariables(json), () => []),
      ),
    );

  const setupFor = (place: WorktreeCommandPlace) =>
    Effect.gen(function* () {
      const worktree = yield* Effect.promise(() => findLinkedWorktree(place.cwd));
      if (worktree === null) return null;
      const firstPort = yield* portOf(worktree.root);
      if (firstPort === null) return null;
      return { firstPort, variables: yield* variablesFor(place, worktree) };
    }).pipe(
      // A command without its ports still runs, on the app's usual port.
      Effect.catchCause((cause) =>
        Effect.logWarning("could not read a worktree's ports", { cwd: place.cwd, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );

  return WorktreePorts.of({
    firstPort: (cwd) => setupFor({ cwd }).pipe(Effect.map((setup) => setup?.firstPort ?? null)),
    environmentFor: (place) =>
      setupFor(place).pipe(
        Effect.map((setup) =>
          setup === null ? {} : worktreeEnvironment(setup.variables, setup.firstPort),
        ),
      ),
    agentSetupFor: ({ portsOnly, ...place }) =>
      setupFor(place).pipe(
        Effect.map((setup) => {
          if (setup === null) return null;
          const variables = portsOnly ? [] : setup.variables;
          return {
            environment: worktreeEnvironment(variables, setup.firstPort),
            instruction: worktreePortsInstruction(variables, setup.firstPort),
          };
        }),
      ),
    release: (worktreePath) =>
      Effect.gen(function* () {
        // The folder is gone, but the one it was in still resolves its links.
        const parent = yield* Effect.promise(() =>
          NodeFs.realpath(NodePath.dirname(worktreePath)).catch(() =>
            NodePath.dirname(worktreePath),
          ),
        );
        const resolved = NodePath.join(parent, NodePath.basename(worktreePath));
        yield* sql`
          DELETE FROM worktree_port_blocks
          WHERE worktree_path IN (${worktreePath}, ${resolved})
        `;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not give a worktree's ports back", { worktreePath, cause }),
        ),
      ),
  });
});

export const WorktreePortsLive = Layer.effect(WorktreePorts, makeWorktreePorts);

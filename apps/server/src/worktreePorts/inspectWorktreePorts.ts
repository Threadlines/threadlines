// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  WorktreePortsError,
  type WorktreePortsInspectInput,
  type WorktreePortsInspectResult,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ENV_FILE_NAMES, suggestWorktreeVariables } from "./variableSuggestions.ts";
import { WorktreePorts } from "./WorktreePorts.ts";

const MAX_ENV_FILE_BYTES = 256 * 1024;

async function readEnvFile(path: string): Promise<string> {
  try {
    const stat = await NodeFs.stat(path);
    if (!stat.isFile() || stat.size > MAX_ENV_FILE_BYTES) return "";
    return await NodeFs.readFile(path, "utf8");
  } catch {
    return "";
  }
}

export const makeInspectWorktreePorts = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery;
  const worktreePorts = yield* WorktreePorts;

  return (
    input: WorktreePortsInspectInput,
  ): Effect.Effect<WorktreePortsInspectResult, WorktreePortsError> =>
    Effect.gen(function* () {
      const project = yield* snapshots.getProjectShellById(input.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (project?.kind !== "workspace") {
        return yield* new WorktreePortsError({ detail: "Couldn't find this project." });
      }
      const files = yield* Effect.promise(() =>
        Promise.all(
          ENV_FILE_NAMES.map((name) => readEnvFile(NodePath.join(project.workspaceRoot, name))),
        ),
      );
      return {
        suggestions: suggestWorktreeVariables(files),
        firstPort: input.cwd === undefined ? null : yield* worktreePorts.firstPort(input.cwd),
      };
    });
});

/** Running other programs for the catalog. A program that is missing or fails gives null. */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { HELPER_CWD } from "../../preview/processCwd.ts";
import type { ProcessRunnerShape } from "../../processRunner.ts";

export type RunTool = (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly timeout?: Duration.Input; readonly cwd?: string },
) => Effect.Effect<ToolOutput | null>;

export interface ToolOutput {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export const makeRunTool =
  (runner: ProcessRunnerShape): RunTool =>
  (command, args, options) =>
    runner
      .run({
        command,
        args,
        timeout: options?.timeout ?? "20 seconds",
        cwd: options?.cwd ?? HELPER_CWD,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((output) => ({
          ok: output.code === 0 && !output.timedOut,
          stdout: output.stdout,
          stderr: output.stderr,
        })),
        Effect.orElseSucceed(() => null),
      );

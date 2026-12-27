import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { resolveCommandOutsideWorkingFolder } from "@threadlines/shared/shell";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";

import { withWindowsTreeKill } from "./windowsTreeKill.ts";

/**
 * The command as the server should start it (@threadlines/shared/windowsCommandLookup):
 * the program gets the user's own command lookup back, so its scripts find
 * programs as they would outside Threadlines. A command run through a shell
 * is left as it is: there cmd.exe looks up the command for us, and so does
 * the batch launcher it runs. Null when the command would only be found in
 * the working folder (resolveCommandOutsideWorkingFolder).
 */
type ChildEnvMap = NonNullable<ChildProcess.CommandOptions["env"]>;
type ChildEnvValue = ChildEnvMap[string];

function mergeProcessEnv(
  base: NodeJS.ProcessEnv,
  overrides: ChildProcess.CommandOptions["env"],
  platform: NodeJS.Platform,
): Record<string, ChildEnvValue> {
  if (!overrides) return { ...base };
  if (platform !== "win32") return { ...base, ...overrides };
  const merged: Record<string, ChildEnvValue> = { ...base };
  const existingKeysByUpper = new Map<string, string>();
  for (const key of Object.keys(merged)) {
    existingKeysByUpper.set(key.toUpperCase(), key);
  }
  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase();
    const existingKey = existingKeysByUpper.get(upper);
    if (existingKey !== undefined && existingKey !== key) {
      delete merged[existingKey];
    }
    if (value === undefined) {
      delete merged[key];
      existingKeysByUpper.delete(upper);
    } else {
      merged[key] = value;
      existingKeysByUpper.set(upper, key);
    }
  }
  return merged;
}

export function withChildEnvironment(
  command: ChildProcess.Command,
  platform: NodeJS.Platform = process.platform,
): ChildProcess.Command | null {
  if (command._tag === "PipedCommand") {
    const left = withChildEnvironment(command.left, platform);
    const right = withChildEnvironment(command.right, platform);
    if (left === null || right === null) return null;
    return left === command.left && right === command.right
      ? command
      : ChildProcess.pipeTo(left, right, command.options);
  }
  const options = command.options;
  if (options.shell) return command;
  const env = options.extendEnv
    ? mergeProcessEnv(process.env, options.env, platform)
    : (options.env ?? process.env);
  const childEnv = withUsualCommandLookup(env);
  let program: string | null = command.command;
  if (platform === "win32" && !command.command.includes("\\") && !command.command.includes("/")) {
    // A variable given as a secret (Redacted) is never one the lookup reads.
    const lookupEnv = Object.fromEntries(
      Object.entries(childEnv).filter((entry): entry is [string, string | undefined] => {
        const value = entry[1];
        return value === undefined || typeof value === "string";
      }),
    );
    program = resolveCommandOutsideWorkingFolder(command.command, lookupEnv, platform);
    if (program === null) return null;
  }
  if (childEnv === env && !options.extendEnv && program === command.command) return command;
  return ChildProcess.make(program, command.args, { ...options, env: childEnv, extendEnv: false });
}

/**
 * Wraps the spawner so every command the server starts through it goes
 * through {@link withChildEnvironment}, and on Windows is ended through
 * {@link withWindowsTreeKill}.
 */
export const layer = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const platformSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner =
      process.platform === "win32" && process.versions.bun === undefined
        ? withWindowsTreeKill(platformSpawner)
        : platformSpawner;
    return ChildProcessSpawner.make((command) => {
      const prepared = withChildEnvironment(command);
      return prepared === null
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description:
                "Found only through a relative PATH entry, which means the working folder",
            }),
          )
        : spawner.spawn(prepared);
    });
  }),
);

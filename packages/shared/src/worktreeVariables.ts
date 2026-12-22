/**
 * What a worktree's own ports look like to the commands that run in it: the
 * names, and how a project's variables take their values from them.
 */
import type { WorktreeVariable } from "@threadlines/contracts";

/** How many ports each worktree has to itself. */
export const WORKTREE_PORT_COUNT = 10;

/**
 * The worktree's first port, set for every command in a worktree. Not
 * `THREADLINES_PORT`: that is the port Threadlines' own server listens on.
 */
export const WORKTREE_PORT_VARIABLE = "THREADLINES_WORKTREE_PORT";

const PORT_TOKEN = /\{port(?:\+([1-9]))?\}/g;

/** `{port}` for the worktree's first port, `{port+1}` for the next, and so on. */
export function worktreePortToken(offset: number): string {
  return offset === 0 ? "{port}" : `{port+${offset}}`;
}

/** The value with this worktree's ports filled in. */
export function expandWorktreeVariable(value: string, firstPort: number): string {
  return value.replace(PORT_TOKEN, (_token, offset: string | undefined) =>
    String(firstPort + Number(offset ?? 0)),
  );
}

/**
 * Names a project can't set: Threadlines' own, and the search path, which a
 * terminal puts together itself.
 */
export function isReservedWorktreeVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith("THREADLINES_") || upper === "PATH";
}

/** What every command in the worktree gets on top of its own environment. */
export function worktreeEnvironment(
  variables: ReadonlyArray<WorktreeVariable>,
  firstPort: number,
): Record<string, string> {
  const env: Record<string, string> = { [WORKTREE_PORT_VARIABLE]: String(firstPort) };
  for (const { name, value } of variables) {
    if (isReservedWorktreeVariable(name)) continue;
    env[name] = expandWorktreeVariable(value, firstPort);
  }
  return env;
}

/**
 * What an agent that starts in a worktree is told. The values are spelled out
 * because not every agent's shell gets them: some providers run one program
 * for several threads.
 */
export function worktreePortsInstruction(
  variables: ReadonlyArray<WorktreeVariable>,
  firstPort: number,
): string {
  const lastPort = firstPort + WORKTREE_PORT_COUNT - 1;
  const intro = `Ports ${firstPort} to ${lastPort} belong to this worktree alone. When you start a server here, use them instead of the app's default port, which the main checkout or another worktree may be using.`;
  const own = Object.entries(worktreeEnvironment(variables, firstPort)).filter(
    ([name]) => name !== WORKTREE_PORT_VARIABLE,
  );
  return own.length === 0
    ? intro
    : `${intro} This project's app reads them from these variables. Set them if your shell doesn't have them: ${own
        .map(([name, value]) => `${name}=${value}`)
        .join(" ")}`;
}

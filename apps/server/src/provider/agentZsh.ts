/**
 * zsh as agents write for it. zsh drops a whole command when one pattern in it
 * matches nothing (`grep x README.md docs/*.md` without a docs folder), where
 * bash runs it with the pattern as written. Agents write for bash, and lose
 * the rest of the command.
 *
 * An agent's shells start from a `.zshenv` of ours, through `ZDOTDIR`. It
 * loads the user's own files first and then turns that off. Scripts those
 * shells start, and the user's terminals, keep zsh's own behaviour.
 *
 * Codex loads a saved copy of the shell and then starts a second zsh for the
 * command, so `.zshenv` leaves `ZDOTDIR` on our folder for that one. The copy
 * can hold a `ZDOTDIR` of the user's. Codex puts ours back after it only when
 * its own settings name ours (see codexAppServerArgs.ts).
 */
import * as fs from "node:fs";
import * as nodePath from "node:path";

import * as Effect from "effect/Effect";

const FOLDER = "agent-zsh";

/** Where the user's own `ZDOTDIR` waits until our `.zshenv` puts it back. */
const USER_ZDOTDIR = "THREADLINES_USER_ZDOTDIR";

const ZSHENV = `# Written by Threadlines when it starts, for the shells its agents run.
# Your own zsh files still load.
threadlines_folder="$ZDOTDIR"
threadlines_yours="\${${USER_ZDOTDIR}:-}"
if [[ -n "\${${USER_ZDOTDIR}:-}" ]]; then
  export ZDOTDIR="$${USER_ZDOTDIR}"
else
  unset ZDOTDIR
  # Some systems choose the folder here, and only when none is set yet.
  for threadlines_file in /etc/zshenv /etc/zsh/zshenv; do
    if [[ -r "$threadlines_file" && "$(<"$threadlines_file")" == *ZDOTDIR* ]]; then
      source "$threadlines_file"
    fi
  done
  unset threadlines_file
fi
unset ${USER_ZDOTDIR}
if [[ -f "\${ZDOTDIR:-$HOME}/.zshenv" ]]; then
  source "\${ZDOTDIR:-$HOME}/.zshenv"
fi
# A pattern that matches nothing goes to the command as written, as in bash.
# A script written for zsh keeps zsh's own way.
if [[ -z "\${ZSH_SCRIPT:-}" ]]; then
  setopt nonomatch
fi
# Codex starts a second zsh for the command itself. That one starts here too.
if [[ "\${ZSH_EXECUTION_STRING:-}" == *shell_snapshots*"exec '"*"' -c '"* ]]; then
  export ZDOTDIR="$threadlines_folder"
  if [[ -n "$threadlines_yours" ]]; then
    export ${USER_ZDOTDIR}="$threadlines_yours"
  fi
fi
unset threadlines_folder threadlines_yours
`;

/** Writes the `.zshenv` agents' shells start from. */
export function writeAgentZsh(folder: string): void {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(nodePath.join(folder, ".zshenv"), ZSHENV);
}

/** The variables that point zsh at that file; none when it isn't there. */
export function agentZshEnvironment(
  folder: string | undefined,
  base: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> {
  // zsh reads nothing at all from a folder that is gone, the user's files included.
  if (folder === undefined || !fs.existsSync(nodePath.join(folder, ".zshenv"))) return {};
  const own = base.ZDOTDIR;
  return {
    ZDOTDIR: folder,
    ...(own !== undefined && own.length > 0 && own !== folder ? { [USER_ZDOTDIR]: own } : {}),
  };
}

/** Our folder, when a process with this environment starts its shells from it. */
export function agentZshFolder(environment: NodeJS.ProcessEnv): string | undefined {
  const folder = environment.ZDOTDIR;
  return folder !== undefined && nodePath.basename(folder) === FOLDER ? folder : undefined;
}

let current: string | undefined;

export const agentZsh = {
  /** Agents started until the scope closes get a `.zshenv` kept in `stateDir`. */
  provide: (stateDir: string) =>
    process.platform === "win32"
      ? Effect.void
      : Effect.acquireRelease(
          Effect.try(() => {
            const folder = nodePath.join(stateDir, FOLDER);
            writeAgentZsh(folder);
            const previous = current;
            current = folder;
            return previous;
          }),
          (previous) =>
            Effect.sync(() => {
              current = previous;
            }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("agents keep zsh's own pattern rules", { error }),
          ),
          Effect.asVoid,
        ),

  environment: (base: NodeJS.ProcessEnv) => agentZshEnvironment(current, base),
};

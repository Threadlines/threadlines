import {
  DEFAULT_VERIFY_MAX_RETRIES,
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  type ProjectScript,
} from "@threadlines/contracts";

interface ProjectScriptRuntimeEnvInput {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
  extraEnv?: Record<string, string>;
}

export function projectScriptCwd(input: {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
}): string {
  return input.worktreePath ?? input.project.cwd;
}

export function projectScriptRuntimeEnv(
  input: ProjectScriptRuntimeEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {
    THREADLINES_PROJECT_ROOT: input.project.cwd,
  };
  if (input.worktreePath) {
    env.THREADLINES_WORKTREE_PATH = input.worktreePath;
  }
  if (input.extraEnv) {
    return { ...env, ...input.extraEnv };
  }
  return env;
}

export function setupProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.runOnWorktreeCreate) ?? null;
}

/** The project's checks: the scripts that run after edits, in the order they run. */
export function verifyProjectScripts(
  scripts: readonly ProjectScript[],
): ReadonlyArray<ProjectScript> {
  return scripts.filter((script) => script.verifyOnTurnEnd === true);
}

/**
 * Restores checks that an older app turned off as a side effect. Up to 0.15.2 a
 * project had one check, so saving a check there clears `verifyOnTurnEnd` on
 * the others and leaves their retry and timeout settings. Turning a check off
 * clears all three.
 */
export function restoreClearedChecks(
  before: readonly ProjectScript[],
  after: readonly ProjectScript[],
): ReadonlyArray<ProjectScript> {
  const checkIds = new Set(verifyProjectScripts(before).map((script) => script.id));
  return after.map((script) =>
    script.verifyOnTurnEnd === undefined &&
    script.verifyMaxRetries !== undefined &&
    script.verifyTimeoutSeconds !== undefined &&
    checkIds.has(script.id)
      ? { ...script, verifyOnTurnEnd: true }
      : script,
  );
}

export function verifyMaxRetriesOf(script: Pick<ProjectScript, "verifyMaxRetries">): number {
  return script.verifyMaxRetries ?? DEFAULT_VERIFY_MAX_RETRIES;
}

export function verifyTimeoutSecondsOf(
  script: Pick<ProjectScript, "verifyTimeoutSeconds">,
): number {
  return script.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
}

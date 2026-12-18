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

export function verifyProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.verifyOnTurnEnd === true) ?? null;
}

export function verifyMaxRetriesOf(script: Pick<ProjectScript, "verifyMaxRetries">): number {
  return script.verifyMaxRetries ?? DEFAULT_VERIFY_MAX_RETRIES;
}

export function verifyTimeoutSecondsOf(
  script: Pick<ProjectScript, "verifyTimeoutSeconds">,
): number {
  return script.verifyTimeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
}

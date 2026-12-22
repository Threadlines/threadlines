/**
 * The environment for an agent program that serves one session: the instance's
 * own, with the ports of the worktree the session is in. An instance without
 * one runs with the server's.
 */
export function sessionEnvironment(
  instanceEnvironment: NodeJS.ProcessEnv | undefined,
  worktreeEnvironment: Readonly<Record<string, string>> | undefined,
): { readonly environment?: NodeJS.ProcessEnv } {
  if (worktreeEnvironment !== undefined) {
    return { environment: { ...(instanceEnvironment ?? process.env), ...worktreeEnvironment } };
  }
  return instanceEnvironment ? { environment: instanceEnvironment } : {};
}

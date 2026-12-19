import { AGENT_GIT_SCOPES, type AgentGitScope } from "@threadlines/contracts";

const SCOPE_RANK = new Map<AgentGitScope, number>(
  AGENT_GIT_SCOPES.map((scope, index) => [scope, index]),
);

/** Deduplicates and sorts blocked scopes into canonical `AGENT_GIT_SCOPES` order. */
export function normalizeAgentGitBlockedScopes(
  scopes: ReadonlyArray<AgentGitScope> | undefined,
): ReadonlyArray<AgentGitScope> {
  if (!scopes || scopes.length === 0) {
    return [];
  }
  const unique = new Set<AgentGitScope>();
  for (const scope of scopes) {
    if (SCOPE_RANK.has(scope)) {
      unique.add(scope);
    }
  }
  return AGENT_GIT_SCOPES.filter((scope) => unique.has(scope));
}

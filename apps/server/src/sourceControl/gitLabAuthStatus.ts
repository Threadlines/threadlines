const HOST_LINE_PATTERN = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:.]+\])(?::\d+)?$/iu;
const LOGGED_IN_PATTERN = /Logged in to .+? as\s+([^\s(]+)/iu;
const GIT_PROTOCOL_PATTERN = /Git operations for .+? configured to use\s+(https|ssh)\s+protocol/iu;
const ENV_TOKEN_HINT_PATTERN = /\b(?:GITLAB_TOKEN|GLAB_TOKEN|OAUTH_TOKEN|GITLAB_ACCESS_TOKEN)\b/u;
const TOKEN_LINE_PATTERN = /^[✓✔✗x!-*\s]*token(?:\s+found|\s+scopes?)?:/iu;

export interface GitLabAuthStatusHost {
  readonly host: string;
  readonly account: string | null;
  readonly preferredProtocol?: "ssh" | "https";
  readonly error?: string | null;
  readonly source?: "cli" | "env";
}

function firstHostErrorLine(lines: ReadonlyArray<string>): string | null {
  for (const line of lines) {
    if (TOKEN_LINE_PATTERN.test(line)) continue;
    if (/^(?:x|✗|!)\s+/iu.test(line)) {
      const cleaned = line.replace(/^(?:x|✗|!)\s+/iu, "").trim();
      if (cleaned.length > 0) return cleaned;
    }
  }
  return null;
}

export function parseGitLabAuthStatusHosts(text: string): ReadonlyArray<GitLabAuthStatusHost> {
  const hosts: GitLabAuthStatusHost[] = [];
  let currentHost: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentHost === null) {
      return;
    }

    const joined = currentLines.join("\n");
    const account = LOGGED_IN_PATTERN.exec(joined)?.[1]?.trim() || null;
    const rawProtocol = GIT_PROTOCOL_PATTERN.exec(joined)?.[1]?.trim().toLowerCase();
    const preferredProtocol =
      rawProtocol === "ssh" || rawProtocol === "https" ? rawProtocol : undefined;
    const error = account === null ? firstHostErrorLine(currentLines) : null;
    const source: "cli" | "env" = ENV_TOKEN_HINT_PATTERN.test(joined) ? "env" : "cli";
    hosts.push({
      host: currentHost,
      account,
      ...(preferredProtocol !== undefined ? { preferredProtocol } : {}),
      ...(error !== null ? { error } : {}),
      ...(source === "env" ? { source } : {}),
    });
    currentHost = null;
    currentLines = [];
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const isHostLine =
      rawLine.length === rawLine.trimStart().length && HOST_LINE_PATTERN.test(line);
    if (isHostLine) {
      flush();
      currentHost = line.toLowerCase();
      continue;
    }

    if (currentHost !== null) {
      currentLines.push(line);
    }
  }

  flush();
  return hosts;
}

export function findAuthenticatedGitLabHost(
  hosts: ReadonlyArray<GitLabAuthStatusHost>,
): GitLabAuthStatusHost | undefined {
  return hosts.find((host) => host.account !== null);
}

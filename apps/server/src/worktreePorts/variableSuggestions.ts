/**
 * Finds the variables a project's app reads its ports from, in its own `.env`
 * files. Only their names and the values rewritten to a worktree's ports leave
 * this file: the rest of an `.env` file can hold secrets.
 */
import {
  MAX_WORKTREE_VARIABLE_NAME_LENGTH,
  MAX_WORKTREE_VARIABLE_VALUE_LENGTH,
  type WorktreeVariable,
} from "@threadlines/contracts";
import {
  isReservedWorktreeVariable,
  WORKTREE_PORT_COUNT,
  worktreePortToken,
} from "@threadlines/shared/worktreeVariables";

/** Read in this order. The first file that has a variable decides its value. */
export const ENV_FILE_NAMES = [
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env",
  ".env.development",
  ".env.local",
  ".env.development.local",
] as const;

const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const PORT_NAME = /(?:^|_)PORT$/i;
/**
 * Ports of services an app connects to. A worktree usually shares those, so a
 * new port would point the app at nothing.
 */
const SERVICE_NAME =
  /DB|DATABASE|POSTGRES|PG|MYSQL|MARIA|SQL|MONGO|REDIS|CACHE|KAFKA|RABBIT|AMQP|ELASTIC|SMTP|MAIL|IMAP|LDAP|PROXY|DEBUG/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

function unquote(raw: string): string {
  const value = raw.trim();
  const quoted = /^(["'])(.*?)\1/.exec(value);
  return quoted ? quoted[2]! : value.replace(/\s+#.*$/, "").trim();
}

function readAssignments(files: ReadonlyArray<string>): ReadonlyMap<string, string> {
  const assignments = new Map<string, string>();
  for (const file of files) {
    for (const line of file.split(/\r?\n/)) {
      const match = ASSIGNMENT.exec(line);
      if (match && !assignments.has(match[1]!)) assignments.set(match[1]!, unquote(match[2]!));
    }
  }
  return assignments;
}

/** The value with its port replaced, when it is a plain address of one of the app's servers. */
function rewriteLocalUrl(value: string, tokens: ReadonlyMap<number, string>): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const token = tokens.get(Number(url.port));
  if (
    token === undefined ||
    !/^(?:https?|wss?):$/.test(url.protocol) ||
    !LOCAL_HOSTS.has(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  // Null when the port is written another way, such as `:03000`.
  const written = `:${url.port}`;
  return value.includes(written) ? value.replace(written, `:${token}`) : null;
}

export function suggestWorktreeVariables(
  files: ReadonlyArray<string>,
): ReadonlyArray<WorktreeVariable> {
  const assignments = [...readAssignments(files)].filter(
    ([name]) =>
      name.length <= MAX_WORKTREE_VARIABLE_NAME_LENGTH && !isReservedWorktreeVariable(name),
  );
  const tokens = new Map<number, string>();
  const suggestions: WorktreeVariable[] = [];
  for (const [name, value] of assignments) {
    if (!PORT_NAME.test(name) || SERVICE_NAME.test(name) || !/^\d{2,5}$/.test(value)) continue;
    const port = Number(value);
    if (port === 0 || port > 65_535) continue;
    if (!tokens.has(port)) {
      if (tokens.size === WORKTREE_PORT_COUNT) continue;
      tokens.set(port, worktreePortToken(tokens.size));
    }
    suggestions.push({ name, value: tokens.get(port)! });
  }
  for (const [name, value] of assignments) {
    if (value.length > MAX_WORKTREE_VARIABLE_VALUE_LENGTH / 2) continue;
    const rewritten = rewriteLocalUrl(value, tokens);
    if (rewritten !== null) suggestions.push({ name, value: rewritten });
  }
  return suggestions.slice(0, 20);
}

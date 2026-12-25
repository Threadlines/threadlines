import { withUsualCommandLookup } from "./windowsCommandLookup.ts";

const APP_VARIABLE_PREFIXES = ["THREADLINES_", "BADCODE_", "T3CODE_", "VITE_"];
const APP_VARIABLES = new Set(["PORT", "ELECTRON_RENDERER_PORT", "ELECTRON_RUN_AS_NODE"]);

function isAppVariable(name: string): boolean {
  const upperCased = name.toUpperCase();
  return (
    APP_VARIABLES.has(upperCased) ||
    APP_VARIABLE_PREFIXES.some((prefix) => upperCased.startsWith(prefix))
  );
}

/**
 * The environment for commands the user writes, in a terminal or in the
 * desktop app's scripts: `env` without the variables Threadlines sets for
 * itself.
 */
export function userCommandEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // First, while the server's marker is still there to say what it added:
  // the filter below drops every THREADLINES_ variable.
  return Object.fromEntries(
    Object.entries(withUsualCommandLookup(env)).filter(
      ([name, value]) => value !== undefined && !isAppVariable(name),
    ),
  );
}

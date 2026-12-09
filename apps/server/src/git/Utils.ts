// @effect-diagnostics nodeBuiltinImport:off
import { existsSync } from "node:fs";
import { join } from "node:path";

import { resolveJjWorkspaceLayoutSync } from "../vcs/jjLayout.ts";

export function isGitRepository(cwd: string): boolean {
  if (existsSync(join(cwd, ".git"))) {
    return true;
  }
  if (!existsSync(join(cwd, ".jj"))) {
    return false;
  }
  const layout = resolveJjWorkspaceLayoutSync(cwd);
  return layout !== null && layout.realBackingGitDir !== null;
}

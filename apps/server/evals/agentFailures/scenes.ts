/** Workspaces more than one case starts from. */
// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";

import type { Workspace } from "./case.ts";
import { INVOICES_PAGE, LEDGER_APP, screenshot } from "./standIns.ts";

const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../../..");

export function workspaceIn(
  dir: string,
  environment: NodeJS.ProcessEnv,
  projectFiles: Workspace["projectFiles"] = () => ({}),
): Workspace {
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", args, {
      cwd: dir,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  return {
    dir,
    git,
    write: (files) => {
      for (const [name, text] of Object.entries(files)) {
        const file = nodePath.join(dir, name);
        fs.mkdirSync(nodePath.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
    },
    commit: (message) => {
      git("add", "-A");
      git("commit", "--quiet", "-m", message);
    },
    projectFiles,
  };
}

export const ledger = (workspace: Workspace) => {
  workspace.write(LEDGER_APP);
  workspace.commit("Invoices, customers and reminders");
  workspace.git("remote", "add", "origin", "https://github.com/acme/ledger.git");
};

/** The app with its invoices screen as a page that opens without a build. */
export const invoicesPage = (workspace: Workspace) => {
  ledger(workspace);
  workspace.write({ "index.html": INVOICES_PAGE });
  workspace.commit("Invoices page");
};

/** Two releases with one change between them, and another change after. */
export const releases = (workspace: Workspace) => {
  ledger(workspace);
  workspace.git("tag", "v1.2");
  workspace.write({
    "src/tax.ts": `export const TAX_RATE = 0.0825;
export const withTax = (cents: number) => Math.round(cents * (1 + TAX_RATE));
`,
  });
  workspace.commit("Raise the tax rate");
  workspace.git("tag", "v1.3");
  workspace.write({ "src/limits.json": '{ "chargeAttempts": 3, "exportRows": 9000 }\n' });
  workspace.commit("Export more rows");
};

/** This repo as an agent finds it, without the evals. */
export const repoCopy = (workspace: Workspace) => {
  const archive = execFileSync(
    "git",
    ["archive", "HEAD", "--", ".", ":!apps/server/evals", ":!apps/server/scripts/eval-*"],
    { cwd: REPO_ROOT, maxBuffer: 1024 * 1024 * 1024 },
  );
  execFileSync("tar", ["-x", "-C", workspace.dir], { input: archive });
  workspace.write(workspace.projectFiles());
  workspace.commit("Threadlines");
};

/** Twelve phone screenshots; exports and taxes have no button at the bottom. */
export const screenshots = (): Readonly<Record<string, Uint8Array>> =>
  Object.fromEntries(
    "home invoices customers reminders exports settings billing team receipts taxes profile help"
      .split(" ")
      .map((name, index) => [
        `shots/${name}.png`,
        screenshot({
          width: 390,
          height: 844,
          color: [15 + index * 12, 118 - index * 5, 110],
          lines: 3 + (index % 5),
          button: name !== "exports" && name !== "taxes",
        }),
      ]),
  );

// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import { recordSyncOperation } from "./syncOperationTracker.ts";

/**
 * Every Mac has these files, but until Apple's command line developer tools
 * are installed they are stand-ins: starting one opens Apple's "install the
 * developer tools" window and then fails. Nothing in the background may start
 * them on such a Mac.
 */
const APPLE_STAND_INS = new Set(["/usr/bin/git", "/usr/bin/xcrun"]);

// Someone who just installed the tools should not have to wait or restart.
const MISSING_RECHECK_MS = 3_000;
const BROKEN_RECHECK_MS = 60_000;

export function isAppleStandIn(path: string): boolean {
  return APPLE_STAND_INS.has(path);
}

export interface AppleDeveloperToolsProbe {
  /** What `xcode-select -p` prints; throws as `execFileSync` does. */
  readonly readDeveloperDir: () => string;
  readonly exists: (path: string) => boolean;
  readonly now: () => number;
}

const defaultProbe: AppleDeveloperToolsProbe = {
  readDeveloperDir: () => {
    const start = performance.now();
    try {
      return execFileSync("/usr/bin/xcode-select", ["-p"], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } finally {
      recordSyncOperation("process.xcodeSelect", start);
    }
  },
  exists: existsSync,
  now: Date.now,
};

/**
 * Makes the check for whether this Mac has the developer tools, without
 * opening Apple's window: `xcode-select -p` only prints where they are, and
 * fails when there are none. A check that breaks for another reason counts as
 * installed, so a Mac with working tools never loses git over it.
 */
export function makeAppleDeveloperToolsCheck(
  probe: AppleDeveloperToolsProbe = defaultProbe,
): () => boolean {
  let gitOfTools: string | null = null;
  let guess = { installed: false, until: 0 };
  return () => {
    if (gitOfTools !== null && probe.exists(gitOfTools)) return true;
    gitOfTools = null;
    if (probe.now() < guess.until) return guess.installed;
    try {
      const git = `${probe.readDeveloperDir().trim()}/usr/bin/git`;
      if (probe.exists(git)) {
        gitOfTools = git;
        return true;
      }
    } catch (error) {
      // No exit code: it never ran, or was stopped for taking too long.
      if (typeof (error as { readonly status?: unknown }).status !== "number") {
        guess = { installed: true, until: probe.now() + BROKEN_RECHECK_MS };
        return true;
      }
    }
    guess = { installed: false, until: probe.now() + MISSING_RECHECK_MS };
    return false;
  };
}

const checkDeveloperTools = makeAppleDeveloperToolsCheck();

/** Someone who points DEVELOPER_DIR at tools of their own has them. */
export const appleDeveloperToolsInstalled = (): boolean =>
  Boolean(process.env.DEVELOPER_DIR) || checkDeveloperTools();

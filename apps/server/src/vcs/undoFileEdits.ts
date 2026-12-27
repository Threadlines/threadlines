import * as Effect from "effect/Effect";

import {
  mergeRegionEditsIntoCurrent,
  parseUnifiedDiffRegions,
  withoutCr,
} from "./LineRegionMerge.ts";
import type { VcsRestoreCheckpointFileEditsInput } from "./VcsDriver.ts";
import type { VcsProcessOutput } from "./VcsProcess.ts";

const MAX_OUTPUT_BYTES = 10_000_000;

// -U0 keeps regions minimal so nearby-but-separate edits stay
// mergeable instead of fusing into one conflicting hunk.
const diffArgs = (from: string, to: string, ...rest: ReadonlyArray<string>) => [
  "diff",
  "-U0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  from,
  to,
  ...rest,
];

/**
 * Takes one or more snapshot transitions back out of a file's content, for Git
 * and Jujutsu checkouts alike. Each step's change (fromCommit -> toCommit) and
 * the drift between that step's base and the evolving content are expressed
 * against the same base, so disjoint regions merge deterministically, including
 * edits that merely touch, like two sessions appending consecutive blocks at the
 * end of a file, which `git apply` and 3-way merges reject. Multi-step inputs
 * roll a thread's turns back one at a time so foreign edits made between turns
 * survive.
 *
 * Returns null on any overlap, verification mismatch, or content the parser
 * cannot interpret exactly (binary, missing-newline markers), and when no step
 * changed the file. Lines that aren't undone keep their bytes, line endings
 * included.
 */
export const undoFileEdits = Effect.fn("undoFileEdits")(function* <E>(input: {
  readonly content: Uint8Array;
  readonly path: string;
  readonly steps: VcsRestoreCheckpointFileEditsInput["steps"];
  readonly git: (
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string;
      readonly allowNonZeroExit?: boolean;
      readonly maxOutputBytes?: number;
    },
  ) => Effect.Effect<VcsProcessOutput, E>;
}) {
  const { git, path } = input;
  // The merged result is written back as UTF-8 text; refuse anything
  // that does not round-trip so untouched bytes can never be mangled.
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input.content);
  } catch {
    return null;
  }
  const endsWithNewline = content.endsWith("\n");
  const textOf = (of: ReadonlyArray<string>) =>
    of.length === 0 ? "" : of.join("\n") + (endsWithNewline ? "\n" : "");
  let lines = content.split("\n");
  if (endsWithNewline) {
    lines.pop();
  }

  let undone = false;
  for (const { fromCommit, toCommit } of input.steps) {
    const inversePatch = yield* git(diffArgs(fromCommit, toCommit, "--", `:(literal)${path}`), {
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    const editRegions = inversePatch.stdoutTruncated
      ? null
      : parseUnifiedDiffRegions(inversePatch.stdout);
    if (editRegions === null) {
      return null;
    }
    if (editRegions.length === 0) {
      // The snapshots are identical for this path; nothing to undo.
      continue;
    }

    const base = `${fromCommit}:${path}`;
    // Git can take Windows line endings off on the way into a snapshot
    // (`core.autocrlf`, `.gitattributes`). Then the file's own don't count.
    let ignoreCr = false;
    if (lines.some((line) => line.endsWith("\r"))) {
      const baseText = yield* git(["cat-file", "blob", base], {
        allowNonZeroExit: true,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      if (baseText.exitCode !== 0 || baseText.stdoutTruncated) {
        return null;
      }
      ignoreCr = !baseText.stdout.includes("\r\n");
    }

    // Drift is diffed blob-to-blob: comparing the snapshot commit
    // against the worktree would consult the index and misreport files
    // that are not tracked there (e.g. created by an agent and never
    // staged) as deleted.
    const baseBlob = yield* git(["rev-parse", "--verify", "--quiet", base], {
      allowNonZeroExit: true,
    });
    const baseOid = baseBlob.exitCode === 0 ? baseBlob.stdout.trim() : "";
    const currentBlob = yield* git(["hash-object", "-w", "--stdin"], {
      stdin: textOf(ignoreCr ? lines.map(withoutCr) : lines),
    });
    const currentOid = currentBlob.stdout.trim();
    if (baseOid.length === 0 || currentOid.length === 0) {
      return null;
    }
    let driftRegions: ReturnType<typeof parseUnifiedDiffRegions> = [];
    if (currentOid !== baseOid) {
      const driftPatch = yield* git(diffArgs(baseOid, currentOid), {
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      driftRegions = driftPatch.stdoutTruncated ? null : parseUnifiedDiffRegions(driftPatch.stdout);
    }
    if (driftRegions === null) {
      return null;
    }

    const merged = mergeRegionEditsIntoCurrent({
      editRegions,
      driftRegions,
      currentLines: lines,
      ignoreCr,
    });
    if (merged === null) {
      return null;
    }
    lines = merged;
    undone = true;
  }
  return undone ? textOf(lines) : null;
});

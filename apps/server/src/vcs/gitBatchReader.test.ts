import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  batchCheckGitObjects,
  batchReadGitObjects,
  disposeGitBatchReaders,
} from "./gitBatchReader.ts";

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

describe("gitBatchReader", () => {
  afterAll(() => {
    disposeGitBatchReaders();
  });

  it("reads commits, binary blobs, empty files, too-large blobs, and missing objects cleanly", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-git-batch-test-"));
    const gitCommonDir = path.join(repoDir, ".git");
    try {
      runGit(repoDir, ["init"]);
      runGit(repoDir, ["config", "user.email", "test@test.com"]);
      runGit(repoDir, ["config", "user.name", "Test"]);

      const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      const large = Buffer.alloc(128 * 1024, 0x61);
      fs.writeFileSync(path.join(repoDir, "bin.dat"), binary);
      fs.writeFileSync(path.join(repoDir, "empty.txt"), "");
      fs.writeFileSync(path.join(repoDir, "large.txt"), large);
      runGit(repoDir, ["add", "."]);
      runGit(repoDir, ["commit", "-m", "initial commit\n\nthreadlines-checkout: ."]);
      const headOid = runGit(repoDir, ["rev-parse", "HEAD"]);

      const checked = await batchCheckGitObjects({
        gitCommonDir,
        specs: [
          `${headOid}:bin.dat`,
          `${headOid}:empty.txt`,
          `${headOid}:large.txt`,
          `${headOid}:does-not-exist.txt`,
          headOid,
        ],
      });
      expect(checked).not.toBeNull();
      expect(checked?.map((e) => (e.kind === "found" ? [e.type, e.size] : ["missing"]))).toEqual([
        ["blob", 256],
        ["blob", 0],
        ["blob", 128 * 1024],
        ["missing"],
        ["commit", expect.any(Number)],
      ]);

      const read = await batchReadGitObjects({
        gitCommonDir,
        specs: [
          `${headOid}^{commit}`,
          `${headOid}:bin.dat`,
          `${headOid}:empty.txt`,
          `${headOid}:large.txt`,
          `${headOid}:missing.txt`,
        ],
        maxBytesPerObject: 4096,
      });
      expect(read).not.toBeNull();
      expect(read?.[0]?.kind).toBe("found");
      if (read?.[0]?.kind === "found") {
        expect(read[0].type).toBe("commit");
        expect(read[0].body.toString("utf8")).toContain("threadlines-checkout: .");
      }
      expect(read?.[1]?.kind).toBe("found");
      if (read?.[1]?.kind === "found") {
        expect(read[1].body.equals(binary)).toBe(true);
      }
      expect(read?.[2]?.kind).toBe("found");
      if (read?.[2]?.kind === "found") {
        expect(read[2].size).toBe(0);
        expect(read[2].body.length).toBe(0);
      }
      // Oversized blob is cleanly drained without breaking stream framing for the next entry.
      expect(read?.[3]).toMatchObject({
        kind: "too-large",
        type: "blob",
        size: 128 * 1024,
      });
      expect(read?.[4]).toEqual({ kind: "missing" });

      // Subsequent query on the same warm worker sees newly created + repacked commits
      // when addressed by immutable OID, and does not block repo deletion on Windows.
      fs.writeFileSync(path.join(repoDir, "after-gc.txt"), "packed\n");
      runGit(repoDir, ["add", "after-gc.txt"]);
      runGit(repoDir, ["commit", "-m", "second"]);
      const secondOid = runGit(repoDir, ["rev-parse", "HEAD"]);
      runGit(repoDir, ["gc"]);

      const afterGc = await batchReadGitObjects({
        gitCommonDir,
        specs: [`${secondOid}:after-gc.txt`],
        maxBytesPerObject: 4096,
      });
      expect(afterGc?.[0]?.kind).toBe("found");
      if (afterGc?.[0]?.kind === "found") {
        expect(afterGc[0].body.toString("utf8")).toBe("packed\n");
      }

      // Reject specs containing newlines (protocol injection guard).
      expect(
        await batchCheckGitObjects({
          gitCommonDir,
          specs: [`${headOid}\nHEAD`],
        }),
      ).toBeNull();
      expect(
        await batchReadGitObjects({
          gitCommonDir,
          specs: [`${headOid}\nHEAD`],
          maxBytesPerObject: 4096,
        }),
      ).toBeNull();
    } finally {
      // Remove while worker is still open to verify no Windows directory lock.
      fs.rmSync(repoDir, { recursive: true, force: true });
      disposeGitBatchReaders(gitCommonDir);
    }
  });
});

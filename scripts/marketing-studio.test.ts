// @effect-diagnostics globalConsole:off globalDate:off globalTimers:off nodeBuiltinImport:off
import * as ChildProcess from "node:child_process";
import * as FileSystem from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";

const repoRoot = NodePath.resolve(NodePath.dirname(fileURLToPath(import.meta.url)), "..");
const studioScript = NodePath.join(repoRoot, "scripts/marketing-studio.ts");

const runStudio = (root: string, args: ReadonlyArray<string>) =>
  ChildProcess.spawnSync(process.execPath, [studioScript, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      THREADLINES_MARKETING_STUDIO_DIR: root,
      THREADLINES_MARKETING_STUDIO_APP_DATA_DIR: NodePath.join(NodePath.dirname(root), "app-data"),
    },
  });

describe("marketing-studio", () => {
  it("refuses reset without --force on an owned studio and refuses forced reset on unowned directories", () => {
    const temporaryRoot = FileSystem.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "threadlines-marketing-studio-test-"),
    );
    const ownedRoot = NodePath.join(temporaryRoot, "owned-studio");
    const ownedSentinel = NodePath.join(ownedRoot, "Orbit", "keep.txt");
    const unownedRoot = NodePath.join(temporaryRoot, "unowned-studio");
    const unownedSentinel = NodePath.join(unownedRoot, "Orbit", "keep.txt");

    try {
      FileSystem.mkdirSync(NodePath.dirname(ownedSentinel), { recursive: true });
      FileSystem.writeFileSync(ownedSentinel, "preserve owned\n", "utf8");
      FileSystem.writeFileSync(
        NodePath.join(ownedRoot, ".threadlines-marketing-studio.json"),
        JSON.stringify({
          kind: "threadlines-marketing-studio",
          version: 1,
          project: "Orbit",
        }),
        "utf8",
      );

      const refusedOwnedReset = runStudio(ownedRoot, ["reset"]);
      assert.equal(refusedOwnedReset.status, 1);
      assert.match(refusedOwnedReset.stderr, /--force/);
      assert.equal(FileSystem.existsSync(ownedSentinel), true);

      FileSystem.mkdirSync(NodePath.dirname(unownedSentinel), { recursive: true });
      FileSystem.writeFileSync(unownedSentinel, "preserve unowned\n", "utf8");

      const refusedUnowned = runStudio(unownedRoot, ["reset", "--force"]);
      assert.equal(refusedUnowned.status, 1);
      assert.match(refusedUnowned.stderr, /not owned by Marketing Studio/i);
      assert.equal(FileSystem.existsSync(unownedSentinel), true);
    } finally {
      FileSystem.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });
});

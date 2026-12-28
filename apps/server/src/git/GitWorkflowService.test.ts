import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { VcsProcessSpawnError } from "@threadlines/contracts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

function makeLayer(input: {
  readonly detect: VcsDriverRegistry.VcsDriverRegistryShape["detect"];
  readonly readUntrustedRepository?: GitVcsDriver.GitVcsDriverShape["readUntrustedRepository"];
}) {
  return GitWorkflowService.layer.pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        detect: input.detect,
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        storedWorktreeOwner: () => Effect.succeed("stored-owner"),
        readUntrustedRepository: input.readUntrustedRepository ?? (() => Effect.succeed(null)),
      }),
    ),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
  );
}

describe("GitWorkflowService", () => {
  // Both cases reach here as "no driver handle", but they mean opposite things
  // to the user: an empty directory invites `git init`, a deleted checkout must
  // not. Offering to initialize a repository at a path the user's agent removed
  // would quietly replace their work with an unrelated empty repo.
  it.effect("marks a status whose directory no longer exists", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const gone = NodePath.join(NodeOS.tmpdir(), "threadlines-definitely-not-here");

      const local = yield* workflow.localStatus({ cwd: gone });
      const full = yield* workflow.status({ cwd: gone });

      assert.isFalse(local.isRepo);
      assert.isTrue(local.pathMissing);
      assert.isTrue(full.pathMissing);
      assert.equal(local.storedWorktreeThreadId, "stored-owner");
      assert.equal(full.storedWorktreeThreadId, "stored-owner");
    }).pipe(
      Effect.provide(
        makeLayer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("leaves pathMissing unset for a directory that is simply not a repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.localStatus({ cwd: NodeOS.tmpdir() });

      assert.isFalse(status.isRepo);
      assert.isUndefined(status.pathMissing);
      assert.isUndefined(status.untrustedRepository);
    }).pipe(
      Effect.provide(
        makeLayer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("names a repository that another account owns", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.status({ cwd: NodeOS.tmpdir() });

      assert.isFalse(status.isRepo);
      assert.deepEqual(status.untrustedRepository, {
        trustCommand: "git config --global --add safe.directory /srv/app",
      });
    }).pipe(
      Effect.provide(
        makeLayer({
          detect: () => Effect.succeed(null),
          readUntrustedRepository: () =>
            Effect.succeed({
              trustCommand: "git config --global --add safe.directory /srv/app",
            }),
        }),
      ),
    ),
  );
});

describe("GitWorkflowService without Git on the computer", () => {
  it.effect("says that Git is missing instead of failing", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const cwd = NodeOS.tmpdir();

      const local = yield* workflow.localStatus({ cwd });
      const full = yield* workflow.status({ cwd });

      assert.isFalse(local.isRepo);
      assert.isTrue(local.gitMissing);
      assert.isTrue(full.gitMissing);
      assert.isNull(yield* workflow.remoteStatus({ cwd }));
      assert.isFalse((yield* workflow.listRefs({ cwd })).isRepo);
      // Work on worktrees still hears that Git couldn't run.
      yield* workflow.listWorktrees({ cwd }).pipe(Effect.flip);
    }).pipe(
      Effect.provide(
        makeLayer({
          detect: ({ cwd }) =>
            Effect.fail(
              new VcsProcessSpawnError({
                operation: "GitVcsDriver.detectRepository",
                command: "git rev-parse --is-inside-work-tree",
                cwd,
                cause: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }),
              }),
            ),
        }),
      ),
    ),
  );
});

describe("resolveRepositoryRootRelation", () => {
  it("reads normalization-only differences as same", () => {
    assert.equal(GitWorkflowService.resolveRepositoryRootRelation("/repo/wt", "/repo/wt"), "same");
    assert.equal(GitWorkflowService.resolveRepositoryRootRelation("/repo/wt", "/repo/wt/"), "same");
    assert.equal(
      GitWorkflowService.resolveRepositoryRootRelation(
        "C:\\Users\\Will\\repo",
        "c:/users/will/repo",
      ),
      "same",
    );
  });

  it("reads a genuine subdirectory as ancestor", () => {
    assert.equal(
      GitWorkflowService.resolveRepositoryRootRelation("/repo", "/repo/apps/web"),
      "ancestor",
    );
  });

  it("resolves symlinks before comparing", () => {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tl-root-relation-"));
    try {
      const repo = NodePath.join(base, "repo");
      const sub = NodePath.join(repo, "packages", "app");
      NodeFS.mkdirSync(sub, { recursive: true });
      const rootLink = NodePath.join(base, "root-link");
      const subLink = NodePath.join(base, "sub-link");
      // Junctions on Windows, which any user can make; symlinks elsewhere.
      NodeFS.symlinkSync(repo, rootLink, "junction");
      NodeFS.symlinkSync(sub, subLink, "junction");

      // A symlinked spelling of the repository root is the same checkout —
      // this was the false "ancestor" that locked healthy panels.
      assert.equal(GitWorkflowService.resolveRepositoryRootRelation(repo, rootLink), "same");
      // A symlink INTO the repository is a genuine parent situation and must
      // keep the safety gate up.
      assert.equal(GitWorkflowService.resolveRepositoryRootRelation(repo, subLink), "ancestor");
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps the gate up when paths still diverge after resolution", () => {
    assert.equal(
      GitWorkflowService.resolveRepositoryRootRelation(
        "/definitely-not-here-a/x",
        "/definitely-not-here-b/x",
      ),
      "ancestor",
    );
  });
});

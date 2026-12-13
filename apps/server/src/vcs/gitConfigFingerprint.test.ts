// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  captureGitConfigFingerprint,
  gitConfigFingerprintStillHolds,
} from "./gitConfigFingerprint.ts";

const OLD_TIME = new Date(Date.now() - 60_000);

const setOldMtime = (filePath: string) =>
  Effect.promise(() => NodeFs.utimes(filePath, OLD_TIME, OLD_TIME));

const makeIsolatedEnv = (globalConfigPath: string): NodeJS.ProcessEnv => ({
  GIT_CONFIG_GLOBAL: globalConfigPath,
  GIT_CONFIG_NOSYSTEM: "1",
});

describe("gitConfigFingerprint", () => {
  it.layer(NodeServices.layer)("fingerprint capture and invalidation", (it) => {
    it.effect(
      "holds when git config is unchanged and invalidates on config or config.worktree edits",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-cfg-fp-" });
          const gitDir = NodePath.join(root, ".git");
          const configPath = NodePath.join(gitDir, "config");
          const globalConfigPath = NodePath.join(root, "global.gitconfig");
          yield* fs.makeDirectory(gitDir);
          yield* fs.writeFileString(
            configPath,
            '[remote "origin"]\n  url = https://github.com/acme/app.git\n',
          );
          yield* setOldMtime(configPath);
          const env = makeIsolatedEnv(globalConfigPath);

          const fp = yield* captureGitConfigFingerprint(root, env);
          assert.isNotNull(fp);
          assert.isTrue(yield* gitConfigFingerprintStillHolds(fp!, env));

          // Adding config.worktree must invalidate immediately.
          const worktreeConfigPath = NodePath.join(gitDir, "config.worktree");
          yield* fs.writeFileString(
            worktreeConfigPath,
            '[remote "origin"]\n  url = https://gitlab.com/acme/app.git\n',
          );
          assert.isFalse(yield* gitConfigFingerprintStillHolds(fp!, env));

          // Re-capturing after aging config.worktree holds, then editing global config invalidates.
          yield* setOldMtime(worktreeConfigPath);
          const fp2 = yield* captureGitConfigFingerprint(root, env);
          assert.isNotNull(fp2);
          assert.isTrue(yield* gitConfigFingerprintStillHolds(fp2!, env));

          yield* fs.writeFileString(
            globalConfigPath,
            '[url "https://git.corp.internal/"]\n  insteadOf = corp:\n',
          );
          assert.isFalse(yield* gitConfigFingerprintStillHolds(fp2!, env));
        }),
    );

    it.effect(
      "fails closed for [include], [includeIf], legacy .git/remotes, racy mtime, and inline env config",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-cfg-failclosed-" });
          const gitDir = NodePath.join(root, ".git");
          const configPath = NodePath.join(gitDir, "config");
          const globalConfigPath = NodePath.join(root, "global.gitconfig");
          yield* fs.makeDirectory(gitDir);
          yield* fs.writeFileString(
            configPath,
            '[remote "origin"]\n  url = https://github.com/acme/app.git\n',
          );
          const env = makeIsolatedEnv(globalConfigPath);

          // Freshly written file is inside the 2s racy window.
          assert.isNull(yield* captureGitConfigFingerprint(root, env));

          // Inline env config must fail closed.
          yield* setOldMtime(configPath);
          assert.isNull(
            yield* captureGitConfigFingerprint(root, {
              ...env,
              GIT_CONFIG_PARAMETERS: "'url.https://example.com/.insteadOf=ex:'",
            }),
          );

          // [includeIf ...] in global config must fail closed.
          yield* fs.writeFileString(
            globalConfigPath,
            '[includeIf "gitdir:~/work/"]\n  path = ~/.gitconfig-work\n',
          );
          yield* setOldMtime(globalConfigPath);
          assert.isNull(yield* captureGitConfigFingerprint(root, env));
          yield* fs.remove(globalConfigPath);

          // Legacy .git/remotes directory must fail closed.
          const remotesDir = NodePath.join(gitDir, "remotes");
          yield* fs.makeDirectory(remotesDir);
          yield* setOldMtime(remotesDir);
          assert.isNull(yield* captureGitConfigFingerprint(root, env));
        }),
    );

    it.effect("follows linked worktree gitdir and commondir pointers", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-cfg-wt-" });
        const commonDir = NodePath.join(root, "main", ".git");
        const worktreeGitDir = NodePath.join(commonDir, "worktrees", "wt1");
        const worktreeDir = NodePath.join(root, "wt1");
        const globalConfigPath = NodePath.join(root, "global.gitconfig");
        yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
        yield* fs.makeDirectory(worktreeDir, { recursive: true });

        const configPath = NodePath.join(commonDir, "config");
        const commondirPath = NodePath.join(worktreeGitDir, "commondir");
        const dotGitPath = NodePath.join(worktreeDir, ".git");
        yield* fs.writeFileString(
          configPath,
          '[remote "origin"]\n  url = https://github.com/acme/app.git\n',
        );
        yield* fs.writeFileString(commondirPath, "../..\n");
        yield* fs.writeFileString(dotGitPath, `gitdir: ${worktreeGitDir}\n`);
        yield* setOldMtime(configPath);
        yield* setOldMtime(commondirPath);
        yield* setOldMtime(dotGitPath);
        const env = makeIsolatedEnv(globalConfigPath);

        const fp = yield* captureGitConfigFingerprint(worktreeDir, env);
        assert.isNotNull(fp);
        assert.isTrue(yield* gitConfigFingerprintStillHolds(fp!, env));

        // Editing common config invalidates the linked worktree's fingerprint.
        yield* fs.writeFileString(
          configPath,
          '[remote "origin"]\n  url = https://github.com/acme/renamed.git\n',
        );
        assert.isFalse(yield* gitConfigFingerprintStillHolds(fp!, env));
      }),
    );

    it.effect(
      "fingerprints nonstandard system config and fails closed on relative GIT_CONFIG_* paths",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-cfg-sys-" });
          const gitDir = NodePath.join(root, ".git");
          const configPath = NodePath.join(gitDir, "config");
          const globalConfigPath = NodePath.join(root, "global.gitconfig");
          const systemConfigPath = NodePath.join(root, "custom-system.gitconfig");
          yield* fs.makeDirectory(gitDir);
          yield* fs.writeFileString(configPath, '[remote "origin"]\n  url = corp:acme/app.git\n');
          yield* fs.writeFileString(
            systemConfigPath,
            '[url "https://git-a.example.com/"]\n  insteadOf = corp:\n',
          );
          yield* setOldMtime(configPath);
          yield* setOldMtime(systemConfigPath);

          // Relative GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM must fail closed.
          assert.isNull(
            yield* captureGitConfigFingerprint(root, {
              GIT_CONFIG_GLOBAL: "relative.gitconfig",
              GIT_CONFIG_NOSYSTEM: "1",
            }),
          );
          assert.isNull(
            yield* captureGitConfigFingerprint(root, {
              GIT_CONFIG_GLOBAL: globalConfigPath,
              GIT_CONFIG_SYSTEM: "relative-system.gitconfig",
            }),
          );

          // Explicit absolute system config is fingerprinted and invalidates on edits.
          const sysEnv: NodeJS.ProcessEnv = {
            GIT_CONFIG_GLOBAL: globalConfigPath,
            GIT_CONFIG_SYSTEM: systemConfigPath,
          };
          const fp = yield* captureGitConfigFingerprint(root, sysEnv);
          assert.isNotNull(fp);
          assert.isTrue(yield* gitConfigFingerprintStillHolds(fp!, sysEnv));

          yield* fs.writeFileString(
            systemConfigPath,
            '[url "https://git-b.example.com/"]\n  insteadOf = corp:\n',
          );
          assert.isFalse(yield* gitConfigFingerprintStillHolds(fp!, sysEnv));
        }),
    );
  });
});

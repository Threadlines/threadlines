// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ServerSettings } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { resolveAgentHistoryDirs } from "./agentHistoryDirs.ts";

const settings = Schema.decodeUnknownSync(ServerSettings);

it.layer(NodeServices.layer)("resolveAgentHistoryDirs", (it) => {
  it.effect("follows a home moved in the agent's settings, else the usual one", () =>
    Effect.gen(function* () {
      const home = NodeOS.homedir();
      assert.deepEqual(yield* resolveAgentHistoryDirs(settings({}), {}), {
        claudeProjectsDir: NodePath.join(home, ".claude", "projects"),
        codexSessionsDir: NodePath.join(home, ".codex", "sessions"),
      });

      const moved = settings({
        providerInstances: {
          codex: { driver: "codex", config: { homePath: "/work/codex" } },
          claudeAgent: {
            driver: "claudeAgent",
            environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/work/claude", sensitive: false }],
          },
        },
      });
      assert.deepEqual(yield* resolveAgentHistoryDirs(moved, {}), {
        claudeProjectsDir: NodePath.resolve("/work/claude/projects"),
        codexSessionsDir: NodePath.resolve("/work/codex/sessions"),
      });
    }),
  );
});

import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import {
  BUNDLED_SERVER_DIST_DIR,
  BUNDLED_SERVER_IMPORTS,
  isImportedByBundledServer,
  SERVER_DIST_DIR,
} from "../../scripts/lib/server-bundles.ts";
import { createWeightedShardSequencer, shardTimingsConfig } from "../../scripts/lib/test-shards.ts";
import { baseConfig } from "../../vite.config.ts";
import shardWeights from "./vitest.shard-weights.json" with { type: "json" };

const bundledPackagePrefixes = [
  // Muse Code's protocol client: ESM with no dependencies of its own.
  "@muse-code/",
  // OpenCode 2's client (with its schema and protocol packages): bundled so a
  // packed server never installs the client's own copy of effect.
  "@opencode/",
  "@pierre/diffs",
  "@threadlines/",
  "effect-acp",
  "effect-codex-app-server",
  "parse5",
];

export function resolveBundledTelemetryConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly posthogKey: string;
  readonly posthogHost: string;
} {
  const telemetryEnabled = env.THREADLINES_TELEMETRY_ENABLED?.trim().toLowerCase() !== "false";
  return {
    posthogKey: telemetryEnabled ? (env.THREADLINES_POSTHOG_KEY?.trim() ?? "") : "",
    posthogHost: env.THREADLINES_POSTHOG_HOST?.trim() || "https://us.i.posthog.com",
  };
}

const bundledTelemetryConfig = resolveBundledTelemetryConfig();

export function shouldBundleCliDependency(id: string): boolean {
  return bundledPackagePrefixes.some((prefix) => id.startsWith(prefix));
}

const sharedPackConfig = {
  define: {
    __THREADLINES_BUNDLED_POSTHOG_KEY__: JSON.stringify(bundledTelemetryConfig.posthogKey),
    __THREADLINES_BUNDLED_POSTHOG_HOST__: JSON.stringify(bundledTelemetryConfig.posthogHost),
  },
  // Built as bin.mjs: the launcher checks the Node version, then loads src/bin.ts.
  entry: { bin: "src/launcher.ts" },
  sourcemap: true,
  clean: true,
  dts: false,
  banner: {
    js: "#!/usr/bin/env node\n",
  },
};

export default mergeConfig(
  baseConfig,
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@threadlines/web#build"],
          cache: false,
        },
      },
    },
    // What each build is for: scripts/lib/server-bundles.ts.
    pack: [
      {
        ...sharedPackConfig,
        name: "server",
        outDir: SERVER_DIST_DIR,
        deps: {
          alwaysBundle: shouldBundleCliDependency,
          onlyBundle: false,
        },
      },
      {
        ...sharedPackConfig,
        name: "bundled-server",
        outDir: BUNDLED_SERVER_DIST_DIR,
        deps: {
          alwaysBundle: (id) => !isImportedByBundledServer(id),
          onlyBundle: false,
          onlyImport: [...BUNDLED_SERVER_IMPORTS],
        },
        // server.ts loads the Node or the Bun platform on demand. Other modules
        // already import the Node one, so here it stays in the main file.
        suppressWarnings: /INEFFECTIVE_DYNAMIC_IMPORT/,
      },
    ],
    test: {
      // Run server test files in parallel with bounded workers: 3 on 4-core CI
      // runners (matching Windows CI) and 25% of cores locally (inherited from
      // the root config) so concurrent root package runs do not oversubscribe.
      fileParallelism: true,
      ...(process.env.CI ? { maxWorkers: 3 } : {}),
      sequence: { sequencer: createWeightedShardSequencer(shardWeights, { parallelFiles: true }) },
      ...shardTimingsConfig(),
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);

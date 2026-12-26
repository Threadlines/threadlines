import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import { createWeightedShardSequencer, shardTimingsConfig } from "../../scripts/lib/test-shards.ts";
import viteConfig, { createWebPlugins } from "./vite.config";
import shardWeights from "./vitest.browser.shard-weights.json" with { type: "json" };

const srcPath = fileURLToPath(new URL("./src", import.meta.url));
const lowMemory = !process.env.CI && process.env.THREADLINES_BROWSER_LOW_MEMORY === "1";
const defaultTabLimit = lowMemory ? 1 : "25%";
const browserViteConfig = {
  ...viteConfig,
  // Eager routes in tests: route code-splitting is a production-bundle
  // concern, and split routes turn the first full-app mount into a cold
  // chunk load that can outlive waitFor timeouts on shared CI runners.
  plugins: createWebPlugins({ routerAutoCodeSplitting: false, lowMemory }),
  test: undefined,
};

export default mergeConfig(
  browserViteConfig,
  defineConfig({
    plugins: [
      {
        name: "threadlines:browser-dependency-maps",
        enforce: "post",
        // Link the hidden maps on disk so Vitest can still resolve dependency
        // frames. Adding the link here also makes Vite honor the empty inline
        // map for files with no imports to rewrite.
        transform(code, id) {
          const env = this.environment;
          if (env.mode !== "dev") return;
          const path = id.split("?", 1)[0] ?? id;
          // Vitest excludes MSW from prebundling. Its JS has adjacent maps too.
          if (!env.depsOptimizer?.isOptimizedDepFile(id) && !path.includes("/node_modules/msw/")) {
            return;
          }
          if (!path.endsWith(".js") || !existsSync(`${path}.map`)) return;
          return `${code}\n//# sourceMappingURL=${basename(path)}.map`;
        },
      },
    ],
    resolve: {
      alias: {
        "~": srcPath,
      },
    },
    server: {
      // The app dev server uses a fixed port, but browser tests need to allow
      // concurrent runs to claim the next available port.
      strictPort: false,
    },
    test: {
      api: {
        strictPort: false,
      },
      include: ["src/**/*.browser.tsx"],
      // CI splits the suite across `--shard` jobs by recorded file time.
      sequence: { sequencer: createWeightedShardSequencer(shardWeights, { parallelFiles: true }) },
      ...shardTimingsConfig(),
      // Each tab runs a Chromium renderer. Leave room for other worktrees.
      // THREADLINES_TEST_WORKERS overrides the local default.
      ...(process.env.CI
        ? {}
        : {
            maxWorkers: process.env.THREADLINES_TEST_WORKERS
              ? Number(process.env.THREADLINES_TEST_WORKERS)
              : defaultTabLimit,
          }),
      browser: {
        enabled: true,
        provider: playwright(),
        instances: [
          {
            browser: "chromium",
            viewport: { width: 1_600, height: 1_300 },
          },
        ],
        headless: true,
        // Avoid sending the full maps to every headless test tab.
        dependencySourcemaps: false,
        // The specs were written for Vitest 4, where text locators match part
        // of an element's text. Vitest 5 matches the whole text by default,
        // which would quietly weaken checks that a fragment is absent, such
        // as `getByText("#< CLIXML")` against raw command output.
        locators: { exact: false },
      },
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  }),
);

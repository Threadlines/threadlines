import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// The desktop shell sends its own startup-failure telemetry (the backend is
// not running to send anything), so it bakes in the same PostHog key the
// server build does. Keep in sync with resolveBundledTelemetryConfig in
// apps/server/vite.config.ts; importing it here would breach the tsconfig
// project boundary.
function resolveBundledTelemetryConfig(env: NodeJS.ProcessEnv = process.env): {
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

// The workspace's own packages are TypeScript sources, so they go into the bundle.
const bundleWorkspacePackages = {
  alwaysBundle: (id: string) => id.startsWith("@threadlines/"),
};

const shared = {
  format: "cjs" as const,
  outDir: "dist-electron",
  sourcemap: true,
  dts: false,
  outExtensions: () => ({ js: ".cjs" }),
};

export default defineConfig({
  pack: [
    {
      ...shared,
      entry: ["src/main.ts"],
      clean: true,
      define: {
        __THREADLINES_BUNDLED_POSTHOG_KEY__: JSON.stringify(bundledTelemetryConfig.posthogKey),
        __THREADLINES_BUNDLED_POSTHOG_HOST__: JSON.stringify(bundledTelemetryConfig.posthogHost),
      },
      deps: bundleWorkspacePackages,
    },
    {
      ...shared,
      entry: ["src/preload.ts"],
    },
    {
      ...shared,
      entry: ["src/startupStatusPreload.ts"],
    },
    {
      ...shared,
      entry: ["src/launchScripts/scriptWatcher.ts"],
      deps: bundleWorkspacePackages,
    },
  ],
  test: {
    // Give each test file an isolated worker without starting another Node process.
    pool: "threads",
    // Share local cores with the other three packages in a root test run.
    ...(process.env.CI ? {} : { maxWorkers: "25%" }),
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});

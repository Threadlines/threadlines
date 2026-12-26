import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel, { type RolldownBabelPreset } from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { resolveGitReleaseVersion } from "@threadlines/shared/gitVersion";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import type { PluginOption } from "vite-plus";
import pkg from "./package.json" with { type: "json" };
import { withReactCompilerCache } from "./reactCompilerCache";
import { releaseNotesPlugin } from "./releaseNotesPlugin";

const port = Number(process.env.PORT ?? 5733);
const host = process.env.HOST?.trim() || "localhost";
const configuredWsUrl = process.env.VITE_WS_URL?.trim();
const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredAppVersion =
  process.env.APP_VERSION?.trim() ||
  process.env.VITE_APP_VERSION?.trim() ||
  resolveGitReleaseVersion() ||
  pkg.version;
const defaultHostedAppUrl = "https://app.threadlines.dev";
const configuredHostedAppUrl = (() => {
  const explicitHostedAppUrl = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicitHostedAppUrl) {
    return explicitHostedAppUrl;
  }
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return defaultHostedAppUrl;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return undefined;
})();
const sourcemapEnv = process.env.THREADLINES_WEB_SOURCEMAP?.trim().toLowerCase();

const buildSourcemap =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

function resolveDevProxyTarget(wsUrl: string | undefined): string | undefined {
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

const devProxyTarget = resolveDevProxyTarget(configuredWsUrl);

// The upright Latin faces the first paint draws with: the UI font, and the
// mono face the sidebar's times and counts use. Matched against the font
// file's source name, so the emitted hash does not matter.
const FIRST_PAINT_FONT_FILES = [
  "schibsted-grotesk-latin-wght-normal.woff2",
  "cascadia-mono-latin-wght-normal.woff2",
];

/**
 * Preloads the first-paint fonts from index.html. A font named only in CSS is
 * requested once a styled text node is laid out, which is after the first
 * text paint, so the page paints in a fallback face and then reflows. The
 * `crossorigin` attribute matches the CORS mode font requests always use, so
 * the preload is reused rather than fetched twice.
 */
function preloadFirstPaintFonts(): PluginOption {
  let base = "/";
  return {
    name: "threadlines:preload-first-paint-fonts",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, context) {
        const assets = Object.values(context.bundle ?? {}).filter(
          (output) =>
            output.type === "asset" &&
            output.names.some((name) => FIRST_PAINT_FONT_FILES.includes(name)),
        );
        if (assets.length !== FIRST_PAINT_FONT_FILES.length) {
          // A renamed font package would silently drop the preload.
          this.error(
            `Expected ${FIRST_PAINT_FONT_FILES.length} first-paint fonts in the bundle, found ${assets.length}.`,
          );
        }
        return assets.map((asset) => ({
          tag: "link",
          attrs: {
            rel: "preload",
            as: "font",
            type: "font/woff2",
            href: `${base}${asset.fileName}`,
            crossorigin: "",
          },
          injectTo: "head",
        }));
      },
    },
  };
}
const webDefine = {
  // In dev mode, tell the web app where the WebSocket server lives
  "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
  "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(configuredHostedAppUrl ?? ""),
  "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
  "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
};

// Unit tests run in Node and do not need TailwindCSS, TanStack Router codegen,
// React Compiler Babel, or font preloading. Keeping only tsconfigPaths and
// webDefine cuts import/transform overhead dramatically while preserving `~/*`
// aliases and APP_VERSION / VITE_* constants.
const unitTestProject = {
  extends: false,
  define: webDefine,
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    name: "unit",
    // These tests run in Node without native addons. Threads keep files
    // isolated and cost less to start than a process per file.
    pool: "threads",
    // This project does not inherit the root config. Leave cores for the
    // other three packages that can run alongside it in a local test run.
    ...(process.env.CI ? {} : { maxWorkers: "25%" }),
    include: ["src/**/*.test.{ts,tsx}"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
} satisfies TestProjectInlineConfiguration;

/**
 * plugin-react's React Compiler preset with its Babel half (a function that
 * names the compiler plugin) called here, so the preset is plain data that
 * plugin-babel can send to its worker threads. Its filters and hooks stay in
 * this process.
 */
function reactCompilerWorkerPreset(): RolldownBabelPreset {
  const compiler = reactCompilerPreset();
  return typeof compiler.preset === "function"
    ? { ...compiler, preset: compiler.preset() }
    : compiler;
}

export function createWebPlugins(options?: {
  readonly routerAutoCodeSplitting?: boolean;
  readonly lowMemory?: boolean;
}): PluginOption[] {
  const reactCompilerParserOpts = { plugins: ["typescript", "jsx"] as const };
  const reactCompilerPackagesExclude = `${fileURLToPath(new URL("../../packages/", import.meta.url)).replaceAll("\\", "/")}**`;
  const reactCompilerPresetConfig = reactCompilerWorkerPreset();
  const reactCompilerFingerprint = JSON.stringify({
    parserOpts: reactCompilerParserOpts,
    preset: reactCompilerPresetConfig.preset,
    packagesExclude: "../../packages/**",
    sourceMap: true,
  });

  return [
    // autoCodeSplitting keeps route components (settings panels, pairing,
    // source-control heavy chat panels) out of the entry chunk so first
    // paint on older machines parses less JS. Browser tests opt out: split
    // routes would load through per-test waitFor windows instead of the
    // module import phase, which times out on slow CI runners.
    tanstackRouter({ autoCodeSplitting: options?.routerAutoCodeSplitting ?? true }),
    react(),
    withReactCompilerCache(
      babel({
        // We need to be explicit about the parser options after moving to @vitejs/plugin-react v6.0.0
        // This is because the babel plugin only automatically parses typescript and jsx based on relative paths (e.g. "**/*.ts")
        // whereas the previous version of the plugin parsed all files with a .ts extension.
        // This caused our packages/ directory to fail to parse, as they are not relative to the CWD.
        parserOpts: { plugins: [...reactCompilerParserOpts.plugins] },
        presets: [reactCompilerPresetConfig],
        // Each React Compiler worker has its own heap. The default pool uses
        // up to four workers. Local browser tests can opt into a smaller pool.
        parallel: options?.lowMemory ? Math.min(2, availableParallelism()) : true,
        exclude: [
          // The plugin's default, which an explicit exclude replaces.
          /[/\\]node_modules[/\\]|^\0rolldown\/runtime\.js$/,
          // The React Compiler only rewrites components and hooks, and the
          // workspace packages the app imports have none. Babel over their
          // large schema files was about a third of dev-server transform time.
          reactCompilerPackagesExclude,
        ],
      }),
      { configFingerprint: reactCompilerFingerprint },
    ),
    tailwindcss(),
    releaseNotesPlugin(),
  ];
}

export default defineConfig({
  run: {
    tasks: {
      // Defined as a task (not a package.json script) so vp can cache it.
      // Browser specs regenerate gitignored design-preview PNGs under src/,
      // and Vitest writes failure screenshots under .vitest/. A task that
      // reads-and-writes an input is never cacheable, so exclude those
      // artifacts from the input fingerprint.
      "test:browser": {
        command: "node ./node_modules/vite-plus/bin/vp test run --config vitest.browser.config.ts",
        // CI needs fresh timings. A replay would skip the reporter.
        cache:
          process.env.CI || process.env.THREADLINES_SHARD_TIMINGS_FILE
            ? false
            : {
                input: [
                  { auto: true },
                  "!src/**/preview-output/**",
                  "!src/**/__screenshots__/**",
                  "!.vitest/**",
                ],
                // Reuse the verdict without restoring old preview screenshots.
                output: [],
                env: [
                  "THREADLINES_TEST_WORKERS",
                  "THREADLINES_BROWSER_LOW_MEMORY",
                  "THREADLINES_REACT_COMPILER_CACHE",
                  "XDG_CACHE_HOME",
                ],
              },
      },
    },
  },
  plugins: [...createWebPlugins(), preloadFirstPaintFonts()],
  // Module workers, matching what the dev server already serves. The default
  // IIFE build cannot code-split, so the highlighting worker's reach into
  // Shiki's bundled-grammar table would inline every grammar into one 11 MB
  // script instead of chunks it never loads.
  worker: { format: "es" },
  optimizeDeps: {
    include: [
      "@pierre/diffs",
      "@pierre/diffs/edit",
      "@pierre/diffs/react",
      "@pierre/diffs/worker/worker.js",
      "effect/Array",
      "effect/Order",
    ],
  },
  define: webDefine,
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    host,
    port,
    strictPort: true,
    ...(devProxyTarget
      ? {
          proxy: {
            "/.well-known": {
              target: devProxyTarget,
              changeOrigin: true,
            },
            "/api": {
              target: devProxyTarget,
              changeOrigin: true,
            },
            "/attachments": {
              target: devProxyTarget,
              changeOrigin: true,
            },
          },
        }
      : {}),
    hmr: {
      // Explicit config so Vite's HMR WebSocket connects reliably
      // inside Electron's BrowserWindow. Vite 8 uses console.debug for
      // connection logs — enable "Verbose" in DevTools to see them.
      protocol: "ws",
      host,
    },
    // Transform the app's import graph as soon as the dev server starts,
    // rather than one import level at a time as the first page load finds
    // it. The desktop window opens seconds after Vite is ready, so that gap
    // goes to transforms instead of idling. Vitest disables pre-transforms,
    // so tests warm only this one file.
    warmup: {
      clientFiles: ["./src/main.tsx"],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // scripts/check-web-bundle-size.ts computes exact level-9 gzip sizes for
    // the startup closure; skipping Vite's per-chunk stdout gzip pass saves
    // seconds across ~300 lazy grammar and route chunks.
    reportCompressedSize: false,
    sourcemap: buildSourcemap,
    rolldownOptions: {
      output: {
        // Keep stable initial libraries and shared startup code in cacheable
        // chunks without pulling lazy routes or heavy on-demand panels into
        // the initial bundle (`tags: ["$initial"]` and `entriesAware: true`).
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              tags: ["$initial"],
              priority: 40,
            },
            {
              name: "vendor-effect",
              test: /node_modules[\\/]effect[\\/]/,
              tags: ["$initial"],
              priority: 35,
            },
            {
              name: "vendor-tanstack",
              test: /node_modules[\\/]@tanstack[\\/]/,
              tags: ["$initial"],
              priority: 32,
            },
            {
              name: "vendor-ui",
              test: /node_modules[\\/](@base-ui|@floating-ui|lucide-react|tailwind-merge|class-variance-authority|clsx|zustand)[\\/]/,
              tags: ["$initial"],
              priority: 30,
            },
            {
              name: "vendor-chat-editor",
              test: /node_modules[\\/](@legendapp|lexical|@lexical)[\\/]/,
              entriesAware: true,
              priority: 25,
            },
            {
              name: "app-contracts",
              test: /packages[\\/]contracts[\\/]/,
              tags: ["$initial"],
              priority: 20,
            },
            {
              name: "app-initial",
              tags: ["$initial"],
              minShareCount: 2,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  test: {
    projects: [defineProject(unitTestProject)],
  },
});

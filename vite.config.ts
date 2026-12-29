import "vite-plus/test/config";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";

export const baseConfig = defineConfig({
  resolve: {
    alias: [
      {
        find: /^@threadlines\/contracts$/,
        replacement: fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)),
      },
      {
        find: /^@threadlines\/contracts\/settings$/,
        replacement: fileURLToPath(
          new URL("./packages/contracts/src/settings.ts", import.meta.url),
        ),
      },
      {
        find: "~",
        replacement: fileURLToPath(new URL("./apps/web/src", import.meta.url)),
      },
    ],
  },
  test: {
    environment: "node",
    // The root test command runs up to four packages at once.
    ...(process.env.CI ? {} : { maxWorkers: "25%" }),
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-electron/**",
      "**/.{idea,git,cache,output,temp}/**",
    ],
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
  fmt: {
    ignorePatterns: [
      ".repos",
      "dist",
      "dist-electron",
      "dist-bundled",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/routeTree.gen.ts",
      "**/worker-configuration.d.ts",
      "packages/effect-codex-app-server/src/_generated/schema.gen.ts",
      // Oxfmt 0.84 adds Astro support. Keep the marketing templates out of this toolchain update.
      "apps/marketing/**/*.astro",
      "apps/web/public/mockServiceWorker.js",
      "apps/web/src/lib/vendor/qrcodegen.ts",
      // The game guide shows these as its prompts made them, so they stay untouched.
      "apps/marketing/public/games/**",
      // Playwright's own generated code, vendored verbatim. Reformatting it
      // would change 311KB of it and break the hash that proves it is theirs.
      "apps/desktop/src/preview/vendor/**",
      "*.icon/**",
    ],
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: [
      ".repos",
      "dist",
      "dist-electron",
      "dist-bundled",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/routeTree.gen.ts",
      "**/worker-configuration.d.ts",
      "apps/web/public/mockServiceWorker.js",
      "apps/web/src/lib/vendor/qrcodegen.ts",
      // The game guide shows these as its prompts made them, so they stay untouched.
      "apps/marketing/public/games/**",
      // Playwright's own generated code, vendored verbatim. Reformatting it
      // would change 311KB of it and break the hash that proves it is theirs.
      "apps/desktop/src/preview/vendor/**",
    ],
    plugins: ["eslint", "oxc", "react", "unicorn", "typescript"],
    jsPlugins: ["./oxlint-plugin-threadlines/index.ts"],
    categories: {
      correctness: "warn",
      suspicious: "warn",
      perf: "warn",
    },
    rules: {
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "oxc/no-map-spread": "off",
      "react-in-jsx-scope": "off",
      "react-hooks/exhaustive-deps": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-boolean-literal-compare": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "threadlines/await-test-page-reset": "error",
      "threadlines/no-faded-muted-foreground": "warn",
      "threadlines/no-inline-schema-compile": "warn",
      "threadlines/no-large-sans-tabular-nums": "error",
      "threadlines/no-raw-shell-spawn": "error",
      "threadlines/no-raw-tailwind-palette": "warn",
      "threadlines/no-repos-import": "error",
      "threadlines/no-restricted-provider-imports": "error",
      "threadlines/no-sticky-bg-background": "error",
      "threadlines/no-transition-all-marketing": "error",
      "threadlines/no-translucent-primary-solid": "error",
      "threadlines/no-unstepped-infinite-animation": "warn",
      "threadlines/prefer-tooltip-prop": "warn",
    },
    options: {
      typeAware: false,
      typeCheck: false,
    },
  },
});

// The React compiler spends most of a lint run on these two components.
// Give each its own cache entry so edits elsewhere can reuse the result.
const chatView = "apps/web/src/components/ChatView.tsx";
const chatComposer = "apps/web/src/components/chat/ChatComposer.tsx";
const lint = "vp lint --report-unused-disable-directives";

export default defineConfig({
  ...baseConfig,
  run: {
    tasks: {
      "lint:chat-view": `${lint} ${chatView}`,
      "lint:chat-composer": `${lint} ${chatComposer}`,
      "lint:other-web": `${lint} apps/web --ignore-pattern=${chatView} --ignore-pattern=${chatComposer}`,
      "lint:all": {
        dependsOn: ["lint:chat-view", "lint:chat-composer", "lint:other-web"],
        command: `${lint} --ignore-pattern=apps/web`,
      },
    },
  },
});

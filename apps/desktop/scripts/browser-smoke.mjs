import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { build } from "vite-plus";

const dir = mkdtempSync(join(tmpdir(), "tl-browser-"));
try {
  await build({
    configFile: false,
    logLevel: "warn",
    define: { "import.meta.dirname": "__dirname" },
    build: {
      ssr: "scripts/browser-smoke.electron.mjs",
      outDir: dir,
      emptyOutDir: false,
      minify: false,
      rolldownOptions: {
        external: ["electron"],
        output: { format: "cjs", entryFileNames: "smoke.cjs" },
      },
    },
    ssr: { noExternal: true },
  });
  mkdirSync(join(dir, "vendor"));
  copyFileSync(
    "src/preview/vendor/playwrightInjected.js",
    join(dir, "vendor/playwrightInjected.js"),
  );
  execFileSync(electron, [join(dir, "smoke.cjs"), `--user-data-dir=${join(dir, "profile")}`], {
    stdio: "inherit",
    timeout: 45_000,
  });
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

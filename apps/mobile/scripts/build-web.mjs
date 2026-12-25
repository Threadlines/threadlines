/**
 * Builds the Threadlines web UI the way the hosted phone app is built (no
 * computer of its own: it pairs with computers), and copies it into www/ for
 * Capacitor to bundle into the APK.
 */
import { execSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(mobileDir, "..", "..");
const webDist = join(repoDir, "apps", "web", "dist");
const www = join(mobileDir, "www");
const version = JSON.parse(readFileSync(join(mobileDir, "package.json"), "utf8")).version;

// `vp build` directly, not `vp run … build`: the task cache doesn't key on
// these env vars, so it could hand back a browser build without the native code.
execSync("pnpm exec vp build", {
  cwd: join(repoDir, "apps", "web"),
  stdio: "inherit",
  env: {
    ...process.env,
    VITE_HOSTED_APP_CHANNEL: "latest",
    VITE_NATIVE_SHELL: "android",
    // The Threadlines version the UI reports to the computer: an app revision
    // (0.13.0-2) is the same Threadlines release, so it must read 0.13.0.
    APP_VERSION: (process.env.APP_VERSION || version).replace(/-\d+$/, ""),
    THREADLINES_WEB_SOURCEMAP: "false",
  },
});

rmSync(www, { recursive: true, force: true });
cpSync(webDist, www, { recursive: true });
// Browser-only files: the shell has no service worker.
for (const file of ["mockServiceWorker.js", "push-sw.js"]) {
  const path = join(www, file);
  if (existsSync(path)) rmSync(path);
}
console.log(`Copied the web UI (${version}) into ${www}`);

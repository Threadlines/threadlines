/**
 * Builds the Android app end to end: the web UI (scripts/build-web.mjs), the
 * Capacitor sync, then Gradle. The APK lands in apps/mobile/dist/.
 *
 *   node scripts/build-apk.mjs debug     # installable debug build (.debug app id)
 *   node scripts/build-apk.mjs release   # signed when android/keystore.properties
 *                                        # or ANDROID_KEYSTORE_* env vars exist
 */
import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const variant = process.argv[2] === "release" ? "release" : "debug";
const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = join(mobileDir, "android");
const version =
  process.env.APP_VERSION ||
  JSON.parse(readFileSync(join(mobileDir, "package.json"), "utf8")).version;

const env = { ...process.env };
// Fill in the usual Windows/macOS/Linux locations when the shell doesn't set them.
if (!env.JAVA_HOME) {
  const jbr = [
    join(process.env.ProgramFiles || "C:/Program Files", "Android", "Android Studio", "jbr"),
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
    "/opt/android-studio/jbr",
  ].find((path) => existsSync(path));
  if (jbr) env.JAVA_HOME = jbr;
}
if (
  !env.ANDROID_HOME &&
  !env.ANDROID_SDK_ROOT &&
  !existsSync(join(androidDir, "local.properties"))
) {
  const home = env.LOCALAPPDATA || env.HOME || "";
  const sdk = [join(home, "Android", "Sdk"), join(home, "Library", "Android", "sdk")].find((path) =>
    existsSync(path),
  );
  if (sdk) env.ANDROID_HOME = sdk;
}

const run = (command, cwd) => execSync(command, { cwd, stdio: "inherit", env });

run("node scripts/build-web.mjs", mobileDir);
run("pnpm exec cap sync android", mobileDir);

const gradle =
  process.platform === "win32" ? `"${join(androidDir, "gradlew.bat")}"` : "sh ./gradlew";
const task = variant === "release" ? "assembleRelease" : "assembleDebug";
run(`${gradle} ${task} --console=plain`, androidDir);

const outputDir = join(androidDir, "app", "build", "outputs", "apk", variant);
const built = ["app-release.apk", "app-release-unsigned.apk", "app-debug.apk"]
  .map((name) => join(outputDir, name))
  .find((path) => existsSync(path));
if (!built) throw new Error(`No APK found in ${outputDir}`);

const distDir = join(mobileDir, "dist");
mkdirSync(distDir, { recursive: true });
const suffix =
  variant === "release" ? (built.endsWith("-unsigned.apk") ? "-unsigned" : "") : "-debug";
const target = join(distDir, `threadlines-mobile-${version}${suffix}.apk`);
copyFileSync(built, target);
console.log(`\nAPK ready: ${target}`);

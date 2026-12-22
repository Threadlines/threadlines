#!/usr/bin/env node
/**
 * Builds the macOS folder size helper into
 * `apps/desktop/dist-native/threadlines-storage-measure`, for both Apple
 * Silicon and Intel.
 *
 * Skips the compiler when a hash of the source and its flags is unchanged, and
 * does nothing on Windows and Linux.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(desktopDir, "native", "macos", "storage-measure", "main.mm");
const outDir = path.join(desktopDir, "dist-native");
const binaryName = "threadlines-storage-measure";
const outBinaryPath = path.join(outDir, binaryName);
const stampPath = path.join(outDir, `${binaryName}.sha256`);

const COMPILER_ARGS = [
  "-std=c++20",
  "-fobjc-arc",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  // What Electron itself needs (MAC_MINIMUM_SYSTEM_VERSION in build-desktop-artifact.ts).
  "-mmacosx-version-min=13.0",
  "-arch",
  "arm64",
  "-arch",
  "x86_64",
  "-framework",
  "Foundation",
];

export function buildMacosStorageMeasureHelper(options = {}) {
  if (process.platform !== "darwin") {
    return { skipped: true, binaryPath: null };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const sourceHash = crypto
    .createHash("sha256")
    .update(COMPILER_ARGS.join("\0"))
    .update("\0")
    .update(fs.readFileSync(sourcePath))
    .digest("hex");
  if (
    !options.force &&
    fs.existsSync(outBinaryPath) &&
    fs.existsSync(stampPath) &&
    fs.readFileSync(stampPath, "utf8").trim() === sourceHash
  ) {
    return { skipped: false, cached: true, binaryPath: outBinaryPath };
  }

  // A folder of its own, because the linker signs the binary under its file name.
  const tmpDir = fs.mkdtempSync(path.join(outDir, `.${binaryName}-`));
  try {
    const builtPath = path.join(tmpDir, binaryName);
    execFileSync("xcrun", ["clang++", ...COMPILER_ARGS, "-o", builtPath, sourcePath], {
      stdio: "inherit",
    });
    fs.chmodSync(builtPath, 0o755);
    fs.renameSync(builtPath, outBinaryPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  fs.writeFileSync(stampPath, `${sourceHash}\n`, "utf8");
  return { skipped: false, cached: false, binaryPath: outBinaryPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildMacosStorageMeasureHelper({ force: process.argv.includes("--force") });
  if (result.skipped) {
    console.log("Skipped macOS folder size helper (non-darwin host).");
  } else if (result.cached) {
    console.log(`macOS folder size helper up to date: ${result.binaryPath}`);
  } else {
    console.log(`Built macOS folder size helper: ${result.binaryPath}`);
  }
}

#!/usr/bin/env node
/**
 * Builds the native macOS computer-use Swift helper into
 * `apps/desktop/dist-native/threadlines-computer-use`.
 *
 * Uses a SHA-256 content hash of the Swift sources so incremental `vp build`
 * runs skip Swift compilation in <50ms when unchanged, and exits cleanly with
 * code 0 on Windows and Linux.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const packageDir = path.join(desktopDir, "native", "macos", "computer-use");
const outDir = path.join(desktopDir, "dist-native");
const binaryName = "threadlines-computer-use";
const outBinaryPath = path.join(outDir, binaryName);
const stampPath = path.join(outDir, `${binaryName}.sha256`);

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".swift") || entry.name === "Package.swift")
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

function computeSourceHash(universal) {
  const hash = crypto.createHash("sha256");
  hash.update(`arch=${universal ? "universal" : process.arch}\n`);
  for (const file of collectSourceFiles(packageDir)) {
    hash.update(path.relative(packageDir, file));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function buildMacosComputerUseHelper(options = {}) {
  const universal =
    options.universal === true || process.env.THREADLINES_UNIVERSAL_MAC_HELPER === "1";
  if (process.platform !== "darwin") {
    return { skipped: true, binaryPath: null };
  }
  if (!fs.existsSync(path.join(packageDir, "Package.swift"))) {
    throw new Error(`Swift package missing at ${packageDir}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const sourceHash = computeSourceHash(universal);
  if (
    !options.force &&
    fs.existsSync(outBinaryPath) &&
    fs.existsSync(stampPath) &&
    fs.readFileSync(stampPath, "utf8").trim() === sourceHash
  ) {
    return { skipped: false, cached: true, binaryPath: outBinaryPath };
  }

  const scratchPath = path.join(outDir, ".swift-build");
  const buildArgs = ["build", "-c", "release", "--scratch-path", scratchPath];
  if (universal) {
    buildArgs.push("--arch", "arm64", "--arch", "x86_64");
  }

  execFileSync("swift", buildArgs, {
    cwd: packageDir,
    stdio: "inherit",
  });

  const binDir = execFileSync(
    "swift",
    [
      "build",
      "-c",
      "release",
      "--scratch-path",
      scratchPath,
      ...(universal ? ["--arch", "arm64", "--arch", "x86_64"] : []),
      "--show-bin-path",
    ],
    { cwd: packageDir, encoding: "utf8" },
  ).trim();

  const builtBinary = path.join(binDir, binaryName);
  if (!fs.existsSync(builtBinary)) {
    throw new Error(`Expected built Swift binary at ${builtBinary}`);
  }

  const tmpBinaryPath = `${outBinaryPath}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(builtBinary, tmpBinaryPath);
  fs.chmodSync(tmpBinaryPath, 0o755);
  fs.renameSync(tmpBinaryPath, outBinaryPath);
  fs.writeFileSync(stampPath, `${sourceHash}\n`, "utf8");

  return { skipped: false, cached: false, binaryPath: outBinaryPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildMacosComputerUseHelper({
    force: process.argv.includes("--force"),
    universal: process.argv.includes("--universal"),
  });
  if (result.skipped) {
    console.log("Skipped macOS computer-use Swift helper (non-darwin host).");
  } else if (result.cached) {
    console.log(`macOS computer-use helper up to date: ${result.binaryPath}`);
  } else {
    console.log(`Built macOS computer-use helper: ${result.binaryPath}`);
  }
}

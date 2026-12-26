#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(import.meta.dirname, "..");
const sources = path.join(desktop, "native/windows/computer-use");
const out = path.join(desktop, "dist-native");

function compilerEnvironment(optional) {
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe",
  );
  if (optional && !fs.existsSync(vswhere)) return null;
  const vs = execFileSync(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
      "-utf8",
    ],
    { encoding: "utf8" },
  ).trim();
  if (optional && !vs) return null;
  if (!vs) throw new Error("Install Visual Studio C++ x64 build tools and the Windows SDK.");
  const result = execFileSync("cmd.exe", ["/d", "/s", "/c", "call vcvars64.bat >nul && set"], {
    cwd: path.join(vs, "VC/Auxiliary/Build"),
    encoding: "utf8",
  });
  const env = {};
  for (const line of result.split(/\r?\n/u)) {
    const index = line.indexOf("=");
    if (index > 0) env[line.slice(0, index).toUpperCase()] = line.slice(index + 1);
  }
  return env;
}

export function computeWindowsComputerUseSourceHash() {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(fileURLToPath(import.meta.url)));
  for (const name of fs.readdirSync(sources).sort()) {
    if (/\.(cpp|h|manifest)$/u.test(name))
      hash.update(name).update(fs.readFileSync(path.join(sources, name)));
  }
  return hash.digest("hex").slice(0, 16);
}

export function computeWindowsComputerUseCacheKey({ optional = false } = {}) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return null;
  }
  const env = compilerEnvironment(optional);
  if (!env) return null;
  const hash = crypto.createHash("sha256");
  hash.update(`x64-${env.VCTOOLSVERSION}-${env.WINDOWSSDKVERSION}`);
  hash.update(fs.readFileSync(fileURLToPath(import.meta.url)));
  for (const name of fs.readdirSync(sources).sort()) {
    if (/\.(cpp|h|manifest)$/u.test(name))
      hash.update(name).update(fs.readFileSync(path.join(sources, name)));
  }
  return { env, sourceHash: computeWindowsComputerUseSourceHash(), digest: hash.digest("hex") };
}

export function buildWindowsComputerUseHelper({
  force = false,
  test = false,
  optional = false,
} = {}) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return { skipped: true, binaryPath: null };
  }
  fs.mkdirSync(out, { recursive: true });
  const key = computeWindowsComputerUseCacheKey({ optional: optional && !test });
  if (!key)
    return {
      skipped: true,
      binaryPath: null,
      reason: "Install Visual Studio C++ x64 build tools to enable Windows inspection.",
    };
  const { env, digest } = key;
  function build(source, name, addon = false) {
    const filename = name + (addon ? ".node" : ".exe");
    const binary = path.join(out, filename);
    const stamp = binary + ".sha256";
    if (
      !force &&
      fs.existsSync(binary) &&
      fs.existsSync(stamp) &&
      fs.readFileSync(stamp, "utf8").trim() === digest
    ) {
      return { cached: true, binaryPath: binary };
    }
    const scratch = fs.mkdtempSync(path.join(out, ".msvc-"));
    try {
      execFileSync(
        "cl.exe",
        [
          "/nologo",
          "/std:c++20",
          "/EHsc",
          "/permissive-",
          "/bigobj",
          "/utf-8",
          "/MT",
          "/O2",
          "/DUNICODE",
          "/D_UNICODE",
          path.join(sources, source),
          ...(addon ? ["/LD"] : []),
          "/Fe:" + filename,
          "/link",
          "/DYNAMICBASE",
          "/NXCOMPAT",
          "/MANIFEST:EMBED",
          addon ? "/MANIFESTUAC:NO" : "/MANIFESTUAC:level='asInvoker' uiAccess='false'",
          "windowsapp.lib",
          "advapi32.lib",
          "user32.lib",
          "gdi32.lib",
          "ole32.lib",
          "oleaut32.lib",
          "version.lib",
          "d3d11.lib",
          "dwmapi.lib",
          "crypt32.lib",
          "wintrust.lib",
          "uiautomationcore.lib",
        ],
        { cwd: scratch, env, stdio: "inherit" },
      );
      fs.renameSync(path.join(scratch, filename), binary);
      fs.writeFileSync(stamp, digest + "\n");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    return { cached: false, binaryPath: binary };
  }
  const result = build("main.cpp", "threadlines-computer-use");
  const focus = build("focus.cpp", "threadlines-win32-focus", true);
  if (test) {
    const handoff = createRequire(import.meta.url)(focus.binaryPath);
    if (handoff(0) !== false) throw new Error("Invalid foreground handoff addon");
    const tests = build("tests.cpp", "inspection-tests");
    execFileSync(tests.binaryPath, [], { stdio: "inherit", timeout: 60_000 });
  }
  return { skipped: false, ...result };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--source-hash")) {
    console.log(computeWindowsComputerUseSourceHash());
    process.exit(0);
  }
  if (process.argv.includes("--cache-key")) {
    const key = computeWindowsComputerUseCacheKey({ optional: true });
    if (key) console.log(`${key.sourceHash}-${key.digest}`);
    process.exit(0);
  }
  const result = buildWindowsComputerUseHelper({
    force: process.argv.includes("--force"),
    optional: process.argv.includes("--if-available"),
    test: process.argv.includes("--test"),
  });
  if (result.skipped)
    console.log(result.reason ?? "Skipped Windows helper. Only Windows x64 is supported.");
  else
    console.log(
      `${result.cached ? "Cached" : "Built"} ${result.binaryPath} (${fs.statSync(result.binaryPath).size} bytes)`,
    );
}

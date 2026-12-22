const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_TIMEOUT_SECONDS = 45 * 60;
const DEFAULT_POLL_SECONDS = 30;
const MAX_CONSECUTIVE_POLL_ERRORS = 8;
const DEFAULT_STAPLE_ATTEMPTS = 4;
const STAPLE_RETRY_SECONDS = 30;
// NSURLErrors that mean no answer came back at all: timed out (-1001), host not
// found (-1003), could not connect (-1004), connection lost (-1005), offline
// (-1009). Others, such as a bad server response (-1011), mean Apple answered.
const STAPLER_CONNECTION_ERROR =
  /Error Domain=NSURLErrorDomain Code=-(1001|1003|1004|1005|1009)\b/u;
const STAPLER_NETWORK_VERDICT = /action failed! Error 68\b/u;
const STAPLER_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const NON_RETRYABLE_SUBMIT_PATTERNS = [
  /HTTP status code:\s*(401|403)\b/u,
  /A required agreement is missing or has expired/u,
  /This request requires an in-effect agreement/u,
  /Unable to authenticate/u,
  /Invalid credentials/u,
];

class FatalNotaryStatusError extends Error {}

function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer when set.`);
  }
  return parsed;
}

function authArgs() {
  const key = process.env.APPLE_API_KEY;
  const keyId = process.env.APPLE_API_KEY_ID;
  const issuer = process.env.APPLE_API_ISSUER;
  if (!key || !keyId || !issuer) {
    throw new Error("APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER are required.");
  }
  return ["--key", key, "--key-id", keyId, "--issuer", issuer];
}

function runNotarytool(args, options = {}) {
  const result = spawnSync("xcrun", ["notarytool", ...args], {
    encoding: "utf8",
    ...options,
  });
  const output = redactNotarySecrets(`${result.stdout || ""}${result.stderr || ""}`).trim();
  if (result.status !== 0) {
    const suffix = output ? `\n\n${output}` : "";
    throw new Error(`notarytool ${args[0]} failed with exit code ${result.status}.${suffix}`);
  }
  return output;
}

function redactNotarySecrets(value) {
  let redacted = value;
  for (const name of ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]) {
    const secret = process.env[name];
    if (secret) {
      redacted = redacted.replaceAll(secret, `[REDACTED ${name}]`);
    }
  }
  return redacted;
}

function runJsonNotarytool(args) {
  const output = runNotarytool([...args, "--output-format", "json"]);
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`notarytool returned non-JSON output:\n\n${output}`, { cause: error });
  }
}

function isNonRetryableSubmitError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return NON_RETRYABLE_SUBMIT_PATTERNS.some((pattern) => pattern.test(message));
}

function formatNonRetryableSubmitFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return [
    "Apple notarization cannot continue because notarytool returned a non-retryable account/authentication error.",
    "If this mentions a missing or expired agreement, sign the pending Apple Developer or App Store Connect agreement for the team used by APPLE_API_ISSUER, then rerun the release.",
    "",
    message,
  ].join("\n");
}

function sleep(seconds) {
  execFileSync("sleep", [String(seconds)], { stdio: "inherit" });
}

function findAppPath(appOutDir) {
  const entries = fs.readdirSync(appOutDir);
  const appName = entries.find((entry) => entry.endsWith(".app"));
  if (!appName) {
    throw new Error(`Could not find a .app bundle in ${appOutDir}`);
  }
  return path.join(appOutDir, appName);
}

function createNotarizationZip(appPath) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "threadlines-notarize-"));
  const zipPath = path.join(tempDir, `${path.basename(appPath, ".app")}.zip`);
  execFileSync(
    "ditto",
    ["-c", "-k", "--sequesterRsrc", "--keepParent", path.basename(appPath), zipPath],
    {
      cwd: path.dirname(appPath),
      stdio: "inherit",
    },
  );
  return { tempDir, zipPath };
}

function submit(zipPath) {
  const maxAttempts = readPositiveIntEnv("THREADLINES_NOTARY_SUBMIT_ATTEMPTS", 3);
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      console.log(
        `[threadlines-notary] Submitting ${zipPath} to Apple (attempt ${attempt}/${maxAttempts})...`,
      );
      const result = runJsonNotarytool(["submit", zipPath, ...authArgs()]);
      if (!result.id) {
        throw new Error(
          `notarytool submit did not return a submission id: ${JSON.stringify(result)}`,
        );
      }
      console.log(`[threadlines-notary] Submission id: ${result.id}`);
      return result.id;
    } catch (error) {
      lastError = error;
      if (isNonRetryableSubmitError(error)) {
        throw new Error(formatNonRetryableSubmitFailure(error), { cause: error });
      }
      if (attempt < maxAttempts) {
        console.warn("[threadlines-notary] Submit failed; retrying in 30 seconds.");
        sleep(30);
      }
    }
  }

  throw lastError;
}

function fetchLog(submissionId) {
  try {
    return runNotarytool(["log", submissionId, ...authArgs()]);
  } catch (error) {
    return `Could not fetch notarization log for ${submissionId}.\n${error.message}`;
  }
}

function waitForAccepted(submissionId) {
  const timeoutSeconds = readPositiveIntEnv(
    "THREADLINES_NOTARY_TIMEOUT_SECONDS",
    DEFAULT_TIMEOUT_SECONDS,
  );
  const pollSeconds = readPositiveIntEnv("THREADLINES_NOTARY_POLL_SECONDS", DEFAULT_POLL_SECONDS);
  const started = Date.now();
  let consecutiveErrors = 0;

  while (Date.now() - started < timeoutSeconds * 1000) {
    try {
      const info = runJsonNotarytool(["info", submissionId, ...authArgs()]);
      consecutiveErrors = 0;
      console.log(`[threadlines-notary] ${submissionId}: ${info.status}`);

      if (info.status === "Accepted") {
        return;
      }

      if (info.status === "Invalid" || info.status === "Rejected") {
        throw new FatalNotaryStatusError(
          `Apple notarization returned ${info.status} for ${submissionId}.\n\n${fetchLog(submissionId)}`,
        );
      }
    } catch (error) {
      if (error instanceof FatalNotaryStatusError) {
        throw error;
      }

      consecutiveErrors += 1;
      if (consecutiveErrors > MAX_CONSECUTIVE_POLL_ERRORS) {
        throw error;
      }
      console.warn(
        `[threadlines-notary] Poll failed (${consecutiveErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}); continuing.`,
      );
    }

    sleep(pollSeconds);
  }

  throw new Error(
    `Timed out after ${timeoutSeconds} seconds waiting for Apple notarization submission ${submissionId}. ` +
      "Check it with `xcrun notarytool info` before retrying.",
  );
}

/**
 * Runs `xcrun stapler <action>`, echoing its output to the build log. A failure
 * carries that output as `error.output`, plus `status` and `signal`, so callers
 * can tell a dropped connection to Apple from a real answer about the app.
 */
function runStapler(action, appPath) {
  const result = spawnSync("xcrun", ["stapler", action, appPath], {
    encoding: "utf8",
    maxBuffer: STAPLER_MAX_OUTPUT_BYTES,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const how = result.signal
      ? `was stopped by ${result.signal}`
      : `failed with exit code ${result.status}`;
    const error = new Error(`xcrun stapler ${action} ${how}.`);
    error.output = `${result.stdout || ""}${result.stderr || ""}`;
    error.status = result.status;
    error.signal = result.signal;
    throw error;
  }
}

/**
 * True when stapler exited on its own after never getting an answer from
 * Apple's ticket service: it printed a connection-level NSURLError (timed out,
 * host not found, could not connect, connection lost, offline) and its own
 * Error 68 verdict. Such a failure says nothing about the app.
 */
function isStaplerNetworkFailure(error) {
  if (!error || typeof error.output !== "string" || typeof error.status !== "number") {
    return false;
  }
  return STAPLER_CONNECTION_ERROR.test(error.output) && STAPLER_NETWORK_VERDICT.test(error.output);
}

/**
 * Runs one `xcrun stapler` action, retrying any failure. Both `staple` and
 * `validate` look the ticket up on Apple's CloudKit service, which drops
 * connections now and then (NSURLError -1005, stapler Error 68) and can lag
 * just after a submission is accepted. A real problem with the app fails every
 * attempt, so it still fails the build.
 */
function runStaplerWithRetries(action, appPath, options) {
  const { attempts, run = runStapler, wait = sleep } = options;
  for (let attempt = 1; ; attempt += 1) {
    try {
      run(action, appPath);
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.warn(
        `[threadlines-notary] stapler ${action} failed (attempt ${attempt}/${attempts}); retrying in ${STAPLE_RETRY_SECONDS} seconds.`,
      );
      wait(STAPLE_RETRY_SECONDS);
    }
  }
}

/**
 * Confirms the stapled ticket with Apple once `staple` has succeeded. `staple`
 * already validates what it attached, so this is a second opinion: an answer
 * that something is wrong still fails the build, but a check that never reached
 * Apple on any attempt only warns. Those dropped connections failed whole
 * release runs whose apps were notarized and stapled correctly.
 */
function validateStapledTicket(appPath, options) {
  const { run = runStapler } = options;
  let lastFailure;
  let realAnswer;
  try {
    runStaplerWithRetries("validate", appPath, {
      ...options,
      run: (action, target) => {
        try {
          run(action, target);
        } catch (error) {
          lastFailure = error;
          if (!realAnswer && !isStaplerNetworkFailure(error)) realAnswer = error;
          throw error;
        }
      },
    });
  } catch (error) {
    // Only the last stapler attempt's own failure can be excused here. A failed
    // wait between attempts, or any attempt that got a real answer, fails the build.
    if (realAnswer) throw realAnswer;
    if (error !== lastFailure) throw error;
    console.warn(
      `[threadlines-notary] stapler validate could not reach Apple on any of ${options.attempts} attempts. ` +
        "The staple step already validated the ticket, so the build continues.",
    );
  }
}

function staple(appPath) {
  const attempts = readPositiveIntEnv(
    "THREADLINES_NOTARY_STAPLE_ATTEMPTS",
    DEFAULT_STAPLE_ATTEMPTS,
  );
  console.log(`[threadlines-notary] Stapling ${appPath}...`);
  runStaplerWithRetries("staple", appPath, { attempts });
  validateStapledTicket(appPath, { attempts });
}

function readSignedEntitlements(appPath) {
  return execFileSync("codesign", ["-d", "--entitlements", ":-", appPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function launchAsNode(appPath) {
  const executable = execFileSync(
    "plutil",
    [
      "-extract",
      "CFBundleExecutable",
      "raw",
      "-o",
      "-",
      path.join(appPath, "Contents", "Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  return spawnSync(path.join(appPath, "Contents", "MacOS", executable), ["-e", "process.exit(0)"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
}

/**
 * Restricted entitlements (the browser panel's passkey keychain group) count
 * only when the embedded provisioning profile authorizes them, and one it does
 * not makes macOS refuse to start the app at all. So an app signed with them is
 * started here, before it is notarized or published: as Node, with no window
 * and no state, which still makes macOS check its signature. An app without
 * them is left alone.
 */
function verifyRestrictedEntitlements(appPath, options = {}) {
  const { readEntitlements = readSignedEntitlements, launch = launchAsNode } = options;
  if (!readEntitlements(appPath).includes("<key>keychain-access-groups</key>")) return;
  if (!fs.existsSync(path.join(appPath, "Contents", "embedded.provisionprofile"))) {
    throw new Error(
      `${appPath} claims a keychain access group but embeds no provisioning profile, so macOS would refuse to start it.`,
    );
  }
  const result = launch(appPath);
  if (result.error || result.status !== 0) {
    const reason = result.error
      ? String(result.error)
      : `exit ${result.status}, signal ${result.signal ?? "none"}`;
    const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
    throw new Error(
      `${appPath} did not start with its restricted entitlements (${reason}). Check that the provisioning profile matches the signing certificate and authorizes the keychain group.${output ? `\n\n${output}` : ""}`,
    );
  }
  console.log(`[threadlines-notary] ${appPath} starts with its restricted entitlements.`);
}

/** The first is the default of verifyBundledMacHelper. */
const BUNDLED_MAC_HELPERS = [
  { label: "computer-use", fileName: "threadlines-computer-use" },
  { label: "folder size", fileName: "threadlines-storage-measure" },
];
const HARDENED_RUNTIME_FLAG = /^CodeDirectory\b.*\bflags=0x[0-9a-f]+\([^)]*\bruntime\b/mu;
const SECURE_TIMESTAMP_LINE = /^Timestamp=/mu;

function verifyHelperCodeSignature(helperPath, label) {
  const verify = spawnSync("codesign", ["--verify", "--strict", "--verbose=2", helperPath], {
    encoding: "utf8",
  });
  if (verify.error) throw verify.error;
  if (verify.status !== 0) {
    const out = `${verify.stdout || ""}${verify.stderr || ""}`.trim();
    throw new Error(
      `Bundled macOS ${label} helper failed codesign verification (${helperPath}).${out ? `\n\n${out}` : ""}`,
    );
  }
}

function inspectHelperSliceSignature(helperPath, arch, label) {
  const details = spawnSync("codesign", ["-dvv", "-a", arch, helperPath], { encoding: "utf8" });
  if (details.error) throw details.error;
  const output = `${details.stdout || ""}${details.stderr || ""}`.trim();
  if (details.status !== 0) {
    throw new Error(
      `Could not read signature details for bundled macOS ${label} helper slice '${arch}' (${helperPath}).${output ? `\n\n${output}` : ""}`,
    );
  }
  return output;
}

function readMachOArchs(binaryPath) {
  return execFileSync("lipo", ["-archs", binaryPath], { encoding: "utf8" })
    .trim()
    .split(/\s+/u)
    .filter((entry) => entry.length > 0);
}

function readAppExecutablePath(appPath) {
  const executable = execFileSync(
    "plutil",
    [
      "-extract",
      "CFBundleExecutable",
      "raw",
      "-o",
      "-",
      path.join(appPath, "Contents", "Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  return path.join(appPath, "Contents", "MacOS", executable);
}

/**
 * Verifies that one helper in `Contents/Resources/bin` is present, executable,
 * covers every architecture of the app binary, passes strict
 * verification across all slices, and carries Hardened Runtime and a secure
 * timestamp on every Mach-O slice before notarization.
 */
function verifyBundledMacHelper(appPath, options = {}) {
  const {
    helper = BUNDLED_MAC_HELPERS[0],
    checkExecutable = (target) => fs.accessSync(target, fs.constants.X_OK),
    verifySignature = verifyHelperCodeSignature,
    inspectSignature = inspectHelperSliceSignature,
    readArchs = readMachOArchs,
    resolveAppExecutable = readAppExecutablePath,
  } = options;
  const relativePath = path.join("Contents", "Resources", "bin", helper.fileName);
  const helperPath = path.join(appPath, relativePath);
  if (!fs.existsSync(helperPath)) {
    throw new Error(
      `${appPath} is missing the bundled macOS ${helper.label} helper at ${relativePath}.`,
    );
  }
  try {
    checkExecutable(helperPath);
  } catch (error) {
    throw new Error(`Bundled macOS ${helper.label} helper at ${helperPath} is not executable.`, {
      cause: error,
    });
  }

  const appArchs = readArchs(resolveAppExecutable(appPath));
  if (appArchs.length === 0) {
    throw new Error(`Could not determine Mach-O architectures for ${appPath}.`);
  }
  const helperArchList = [...new Set(readArchs(helperPath))];
  const helperArchs = new Set(helperArchList);
  const missingArchs = appArchs.filter((arch) => !helperArchs.has(arch));
  if (missingArchs.length > 0) {
    throw new Error(
      `Bundled macOS ${helper.label} helper at ${helperPath} is missing architecture(s) [${missingArchs.join(", ")}] required by ${appPath} (helper has: ${helperArchList.join(", ") || "none"}).`,
    );
  }

  verifySignature(helperPath, helper.label);
  for (const arch of helperArchList) {
    const signatureOutput = inspectSignature(helperPath, arch, helper.label);
    if (!HARDENED_RUNTIME_FLAG.test(signatureOutput)) {
      throw new Error(
        `Bundled macOS ${helper.label} helper slice '${arch}' at ${helperPath} is not signed with Hardened Runtime (required for Apple notarization).\n\n${signatureOutput}`,
      );
    }
    if (!SECURE_TIMESTAMP_LINE.test(signatureOutput)) {
      throw new Error(
        `Bundled macOS ${helper.label} helper slice '${arch}' at ${helperPath} is missing a secure timestamp (required for Apple notarization).\n\n${signatureOutput}`,
      );
    }
  }
  console.log(
    `[threadlines-notary] Verified signed macOS ${helper.label} helper (${helperArchList.join(" ")}) in ${appPath}.`,
  );
}

module.exports = async function notarizeAfterSign(context) {
  if (process.platform !== "darwin") return;

  const appPath = findAppPath(context.appOutDir);
  verifyRestrictedEntitlements(appPath);
  for (const helper of BUNDLED_MAC_HELPERS) verifyBundledMacHelper(appPath, { helper });
  console.log(`[threadlines-notary] Preparing ${appPath} for notarization.`);

  const { tempDir, zipPath } = createNotarizationZip(appPath);
  try {
    const submissionId = submit(zipPath);
    waitForAccepted(submissionId);
    staple(appPath);
    console.log(`[threadlines-notary] Notarization complete for ${appPath}.`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
};

module.exports.isNonRetryableSubmitError = isNonRetryableSubmitError;
module.exports.formatNonRetryableSubmitFailure = formatNonRetryableSubmitFailure;
module.exports.redactNotarySecrets = redactNotarySecrets;
module.exports.runStaplerWithRetries = runStaplerWithRetries;
module.exports.validateStapledTicket = validateStapledTicket;
module.exports.isStaplerNetworkFailure = isStaplerNetworkFailure;
module.exports.verifyRestrictedEntitlements = verifyRestrictedEntitlements;
module.exports.verifyBundledMacHelper = verifyBundledMacHelper;
module.exports.BUNDLED_MAC_HELPERS = BUNDLED_MAC_HELPERS;

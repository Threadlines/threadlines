/**
 * Zero-extension Chromium remote-debugging discovery via Chrome 144+'s
 * `DevToolsActivePort` file (`chrome://inspect/#remote-debugging`).
 *
 * Security invariant: reads ONLY the two-line `DevToolsActivePort` file.
 * Never reads `Cookies`, `Login Data`, `Local State`, or any profile SQLite file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ChromeBrowserId =
  | "chrome"
  | "chrome-beta"
  | "chrome-canary"
  | "brave"
  | "edge"
  | "custom";

export interface ChromeBrowserCandidate {
  readonly id: ChromeBrowserId;
  readonly label: string;
  readonly userDataDir: string;
}

export type ChromeDiscoveryEntry =
  | {
      readonly id: ChromeBrowserId;
      readonly label: string;
      readonly status: "ready";
      readonly port: number;
      readonly wsPath: string;
      readonly wsUrl: string;
      readonly activePortPath: string;
    }
  | {
      readonly id: ChromeBrowserId;
      readonly label: string;
      readonly status: "permission_denied" | "toggle_off" | "invalid_port_file" | "not_installed";
      readonly activePortPath: string;
      readonly detail: string;
    };

export function defaultChromiumCandidates(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): ReadonlyArray<ChromeBrowserCandidate> {
  if (platform === "darwin") {
    const appSupport = path.join(homeDir, "Library", "Application Support");
    return [
      {
        id: "chrome",
        label: "Google Chrome",
        userDataDir: path.join(appSupport, "Google", "Chrome"),
      },
      {
        id: "chrome-beta",
        label: "Google Chrome Beta",
        userDataDir: path.join(appSupport, "Google", "Chrome Beta"),
      },
      {
        id: "chrome-canary",
        label: "Google Chrome Canary",
        userDataDir: path.join(appSupport, "Google", "Chrome Canary"),
      },
      {
        id: "brave",
        label: "Brave",
        userDataDir: path.join(appSupport, "BraveSoftware", "Brave-Browser"),
      },
      {
        id: "edge",
        label: "Microsoft Edge",
        userDataDir: path.join(appSupport, "Microsoft Edge"),
      },
    ];
  }

  if (platform === "linux") {
    const configDir = path.join(homeDir, ".config");
    return [
      { id: "chrome", label: "Google Chrome", userDataDir: path.join(configDir, "google-chrome") },
      {
        id: "brave",
        label: "Brave",
        userDataDir: path.join(configDir, "BraveSoftware", "Brave-Browser"),
      },
      { id: "edge", label: "Microsoft Edge", userDataDir: path.join(configDir, "microsoft-edge") },
    ];
  }

  if (platform === "win32") {
    const localAppData =
      homeDir !== os.homedir()
        ? path.join(homeDir, "AppData", "Local")
        : (process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"));
    return [
      {
        id: "chrome",
        label: "Google Chrome",
        userDataDir: path.join(localAppData, "Google", "Chrome", "User Data"),
      },
      {
        id: "chrome-beta",
        label: "Google Chrome Beta",
        userDataDir: path.join(localAppData, "Google", "Chrome Beta", "User Data"),
      },
      {
        id: "chrome-canary",
        label: "Google Chrome Canary",
        userDataDir: path.join(localAppData, "Google", "Chrome SxS", "User Data"),
      },
      {
        id: "brave",
        label: "Brave",
        userDataDir: path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
      },
      {
        id: "edge",
        label: "Microsoft Edge",
        userDataDir: path.join(localAppData, "Microsoft", "Edge", "User Data"),
      },
    ];
  }

  return [];
}

/**
 * Parses Chrome's two-line `DevToolsActivePort` format strictly:
 * Line 1: loopback port integer (1024..65535)
 * Line 2: WebSocket path starting with `/devtools/browser/`
 */
export function parseDevToolsActivePort(raw: string):
  | { readonly ok: true; readonly port: number; readonly wsPath: string; readonly wsUrl: string }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) {
    return { ok: false, error: "DevToolsActivePort is incomplete." };
  }
  const port = Number.parseInt(lines[0]!, 10);
  if (!Number.isInteger(port) || String(port) !== lines[0] || port < 1024 || port > 65535) {
    return { ok: false, error: "DevToolsActivePort contains an invalid port number." };
  }
  const wsPath = lines[1]!;
  if (!wsPath.startsWith("/devtools/browser/") || /[\s\\]/u.test(wsPath)) {
    return { ok: false, error: "DevToolsActivePort contains an unexpected WebSocket path." };
  }
  return {
    ok: true,
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  };
}

function isErrnoCode(err: unknown, codes: ReadonlyArray<string>): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && codes.includes(code);
}

/**
 * Inspects each candidate browser's `DevToolsActivePort` without reading any
 * profile databases or cookies.
 */
export function discoverChromiumDebugEndpoints(
  options: {
    readonly candidates?: ReadonlyArray<ChromeBrowserCandidate> | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly homeDir?: string | undefined;
  } = {},
): ReadonlyArray<ChromeDiscoveryEntry> {
  const candidates =
    options.candidates ?? defaultChromiumCandidates(options.platform, options.homeDir);

  return candidates.map((candidate): ChromeDiscoveryEntry => {
    const activePortPath = path.join(candidate.userDataDir, "DevToolsActivePort");
    try {
      const content = fs.readFileSync(activePortPath, "utf8");
      const parsed = parseDevToolsActivePort(content);
      if (!parsed.ok) {
        return {
          id: candidate.id,
          label: candidate.label,
          status: "invalid_port_file",
          activePortPath,
          detail: parsed.error,
        };
      }
      return {
        id: candidate.id,
        label: candidate.label,
        status: "ready",
        port: parsed.port,
        wsPath: parsed.wsPath,
        wsUrl: parsed.wsUrl,
        activePortPath,
      };
    } catch (err) {
      if (isErrnoCode(err, ["EPERM", "EACCES"])) {
        const effectivePlatform = options.platform ?? process.platform;
        return {
          id: candidate.id,
          label: candidate.label,
          status: "permission_denied",
          activePortPath,
          detail:
            effectivePlatform === "darwin"
              ? "macOS blocked access to Chrome's folder. Allow Threadlines in System Settings > Privacy & Security > Files & Folders."
              : `Access to ${candidate.label}'s profile folder was denied. Check the folder permissions.`,
        };
      }
      if (isErrnoCode(err, ["ENOENT"])) {
        // Distinguish "browser installed, toggle off" vs "browser not installed" without reading contents.
        let dirExists = false;
        try {
          dirExists = fs.existsSync(candidate.userDataDir);
        } catch {
          dirExists = false;
        }
        const scheme =
          candidate.id === "edge" || candidate.id === "brave" ? candidate.id : "chrome";
        return {
          id: candidate.id,
          label: candidate.label,
          status: dirExists ? "toggle_off" : "not_installed",
          activePortPath,
          detail: dirExists
            ? `Open ${scheme}://inspect/#remote-debugging in ${candidate.label} and turn on Allow remote debugging.`
            : `${candidate.label} profile folder was not found.`,
        };
      }
      return {
        id: candidate.id,
        label: candidate.label,
        status: "invalid_port_file",
        activePortPath,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

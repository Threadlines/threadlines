import type { ServerConfigShape } from "../config.ts";

export function parseLoopbackBridgeUrl(raw: string | undefined): string | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
      return null;
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `http://127.0.0.1:${port}`;
  } catch {
    return null;
  }
}

export function windowsBrowserControlAvailable(
  config: Pick<ServerConfigShape, "desktopControlUrl" | "desktopControlToken"> | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "win32" &&
    !!config?.desktopControlToken?.trim() &&
    parseLoopbackBridgeUrl(config.desktopControlUrl) !== null
  );
}

export function computerToolsEnabled(
  settings:
    | { readonly enableComputerUse?: boolean; readonly enableChromeControl?: boolean }
    | null
    | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    settings?.enableChromeControl === true ||
    (platform !== "win32" && settings?.enableComputerUse === true)
  );
}

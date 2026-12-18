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
    | {
        readonly enableWindowsAppInspection?: boolean;
        readonly enableWindowsAppLaunch?: boolean;
        readonly enableWindowsForegroundControl?: boolean;
        readonly enableWindowsAppInteraction?: boolean;
        readonly enableComputerUse?: boolean;
        readonly enableChromeControl?: boolean;
      }
    | null
    | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    settings?.enableChromeControl === true ||
    (platform === "win32"
      ? settings?.enableWindowsAppInspection === true
      : platform === "darwin" && settings?.enableComputerUse === true)
  );
}

export function windowsInspectionAvailable(
  config:
    | Pick<ServerConfigShape, "desktopControlUrl" | "desktopControlToken" | "windowsAppInspection">
    | undefined,
  platform: NodeJS.Platform = process.platform,
) {
  return windowsBrowserControlAvailable(config, platform) && config?.windowsAppInspection === true;
}
export function windowsInteractionAvailable(
  config:
    | Pick<
        ServerConfigShape,
        | "desktopControlUrl"
        | "desktopControlToken"
        | "windowsAppInspection"
        | "windowsAppInteraction"
      >
    | undefined,
  platform: NodeJS.Platform = process.platform,
) {
  return windowsInspectionAvailable(config, platform) && config?.windowsAppInteraction === true;
}
export function windowsForegroundAvailable(
  config:
    | (Parameters<typeof windowsInteractionAvailable>[0] & {
        windowsForegroundControl?: boolean | undefined;
      })
    | undefined,
  platform: NodeJS.Platform = process.platform,
) {
  return windowsInteractionAvailable(config, platform) && config?.windowsForegroundControl === true;
}
export function windowsLaunchAvailable(
  config:
    | (Parameters<typeof windowsInspectionAvailable>[0] & {
        windowsAppLaunch?: boolean | undefined;
      })
    | undefined,
  platform: NodeJS.Platform = process.platform,
) {
  return windowsInspectionAvailable(config, platform) && config?.windowsAppLaunch === true;
}
export type WindowsTools = {
  launch: boolean;
  foreground: boolean;
  browser: boolean;
  inspection: boolean;
  interaction: boolean;
};
export function windowsTools(
  settings:
    | {
        enableChromeControl?: boolean;
        enableWindowsAppInspection?: boolean;
        enableWindowsAppLaunch?: boolean;
        enableWindowsForegroundControl?: boolean;
        enableWindowsAppInteraction?: boolean;
      }
    | undefined,
  available: boolean,
  interactionAvailable: boolean,
  foregroundAvailable = false,
  launchAvailable = false,
): WindowsTools {
  const interaction =
    available &&
    interactionAvailable &&
    settings?.enableWindowsAppInspection === true &&
    settings.enableWindowsAppInteraction === true;
  return {
    launch:
      available &&
      launchAvailable &&
      settings?.enableWindowsAppInspection === true &&
      settings.enableWindowsAppLaunch === true,
    foreground:
      interaction && foregroundAvailable && settings?.enableWindowsForegroundControl === true,
    browser: settings?.enableChromeControl === true,
    interaction,
    inspection: available && settings?.enableWindowsAppInspection === true,
  };
}

export type UnixComputerTools = {
  readonly browser: boolean;
  readonly nativeApps: boolean;
};

export function unixComputerTools(
  settings:
    | {
        readonly enableComputerUse?: boolean;
        readonly enableChromeControl?: boolean;
      }
    | undefined,
  platform: NodeJS.Platform = process.platform,
): UnixComputerTools {
  return {
    browser: settings?.enableChromeControl === true,
    nativeApps: platform === "darwin" && settings?.enableComputerUse === true,
  };
}

// Provider adapters build prompts synchronously, outside the Effect context.
// One desktop backend owns the provider sessions for this process.
let providerSelection: WindowsTools | undefined;
export function setProviderWindowsTools(next: WindowsTools | undefined) {
  providerSelection = next;
}
export function providerWindowsTools() {
  return (
    providerSelection ?? {
      launch: false,
      browser: true,
      inspection: false,
      interaction: false,
      foreground: false,
    }
  );
}
let providerUnixSelection: UnixComputerTools | undefined;
export function setProviderUnixComputerTools(next: UnixComputerTools | undefined) {
  providerUnixSelection = next;
}
export function providerUnixComputerTools(
  platform: NodeJS.Platform = process.platform,
): UnixComputerTools {
  const nativeApps = platform === "darwin";
  if (providerUnixSelection === undefined) {
    return { browser: true, nativeApps };
  }
  return {
    browser: providerUnixSelection.browser,
    nativeApps: nativeApps && providerUnixSelection.nativeApps,
  };
}
// A warm provider may already have cached its MCP tool list.
export function computerStandbyKey(attached: boolean) {
  if (!attached) return false;
  return process.platform === "win32" ? providerWindowsTools() : providerUnixComputerTools();
}

export function enabledUnixTool(name: string, flags: UnixComputerTools) {
  return name.startsWith("chrome_") ? flags.browser : flags.nativeApps;
}

export function enabledWindowsTool(name: string, flags: WindowsTools) {
  return name.startsWith("chrome_")
    ? flags.browser
    : flags.inspection &&
        (["computer_apps", "computer_snapshot", "computer_screenshot"].includes(name) ||
          (name === "computer_app" && (flags.launch || flags.interaction || flags.foreground)) ||
          (flags.interaction &&
            (["computer_click", "computer_type", "computer_scroll"].includes(name) ||
              (flags.foreground && ["computer_drag", "computer_press"].includes(name)))));
}

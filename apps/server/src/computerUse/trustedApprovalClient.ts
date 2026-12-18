/**
 * Trusted approval client validation and unified macOS app/browser policy
 * enforced on the server side (`apps/server`) before forwarding approvals or
 * mutating Computer & Chrome settings.
 *
 * Keeps anti-self-approval checks pure and directly unit-testable.
 */
import {
  type AuthClientMetadata,
  type AuthSessionRole,
  RELAY_DEVICE_SESSION_SUBJECT,
  type ServerSettingsPatch,
} from "@threadlines/contracts";

import { DESKTOP_BOOTSTRAP_SUBJECT, thisComputerAddresses } from "../auth/utils.ts";
import { sessionDevicePlace } from "../orchestration/messageSentFrom.ts";

export interface ComputerApprovalClientSession {
  readonly localDesktopRenderer?: boolean;
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly client: AuthClientMetadata;
}

/**
 * Returns true only for trusted approval surfaces:
 * - the native Threadlines Electron desktop window (`subject === "desktop-bootstrap"`),
 * - a phone or tablet paired through Relay (`subject === "relay-device"` with mobile/tablet deviceType), OR
 * - an authenticated non-bot remote client connecting directly from another IP address.
 *
 * Returns false for peer links, bots, any same-machine browser session (localhost,
 * LAN IP, or loopback Tailscale proxy), AND desktop/unknown browsers paired through
 * Relay (because a Chrome tab on this very Mac can pair through Relay) so a controlled
 * browser tab can never self-approve grants, inspect pending tab pickers, or flip
 * Computer & Chrome settings.
 */
export function isTrustedComputerApprovalClient(
  session: ComputerApprovalClientSession,
  ownAddresses: () => ReadonlySet<string> = thisComputerAddresses,
): boolean {
  if (session.role === "peer") return false;
  if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT) return true;
  if (session.subject === RELAY_DEVICE_SESSION_SUBJECT) {
    return session.client.deviceType === "mobile" || session.client.deviceType === "tablet";
  }
  if (session.client.deviceType === "bot") return false;
  return sessionDevicePlace(session, ownAddresses) === "elsewhere";
}

export function isLocalDesktopApproval(session: ComputerApprovalClientSession) {
  return (
    session.role === "owner" &&
    session.subject === DESKTOP_BOOTSTRAP_SUBJECT &&
    session.localDesktopRenderer === true
  );
}
export function patchTouchesComputerControlSettings(patch: ServerSettingsPatch): boolean {
  return (
    patch.enableWindowsAppInspection !== undefined ||
    patch.enableWindowsAppInteraction !== undefined ||
    patch.enableWindowsAppLaunch !== undefined ||
    patch.enableWindowsForegroundControl !== undefined ||
    patch.windowsAllowedApps !== undefined ||
    patch.removeWindowsAllowedApp !== undefined ||
    patch.windowsBlockedApps !== undefined ||
    patch.computerAppApprovalMode !== undefined ||
    patch.chromeApprovalMode !== undefined ||
    patch.enableComputerUse !== undefined ||
    patch.enableChromeControl !== undefined ||
    patch.computerAlwaysAllowedApps !== undefined ||
    patch.computerBlockedApps !== undefined
  );
}

/** Keep in sync with `apps/desktop/src/computerUse/computerUsePolicy.ts`. */
export const BLOCKED_BUNDLE_PREFIXES: ReadonlyArray<string> = [
  "com.1password.",
  "com.agilebits.",
  "com.bitwarden.",
  "dev.threadlines.",
  "com.threadlines.",
];

export const BLOCKED_EXACT_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.passwords",
  "com.apple.keychainaccess",
  "com.apple.systempreferences",
  "org.keepassxc.keepassxc",
  "com.apple.securityagent",
  "com.apple.coreservicesuiagent",
  "com.apple.usernotificationcenter",
  "com.apple.universalaccessauthwarn",
]);

export const BROWSER_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.canary",
  "com.google.chrome.dev",
  "com.google.chrome.for.testing",
  "org.chromium.chromium",
  "org.chromium.chromium.dev",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "company.thebrowser.browser",
  "company.thebrowser.dia",
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "com.operasoftware.opera",
  "com.vivaldi.vivaldi",
]);

export function normalizeBundleId(bundleId: string): string {
  return bundleId.trim().toLowerCase();
}

export function isBundleHardBlocked(bundleId: string): boolean {
  const lower = normalizeBundleId(bundleId);
  if (lower.length === 0) return true;
  if (BLOCKED_EXACT_BUNDLE_IDS.has(lower)) return true;
  return BLOCKED_BUNDLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isBrowserBundle(bundleId: string): boolean {
  return BROWSER_BUNDLE_IDS.has(normalizeBundleId(bundleId));
}

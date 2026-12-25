/**
 * The app's own native plugin (apps/mobile/android/.../ThreadlinesShellPlugin.java):
 * the background connection service and the battery settings it depends on.
 */
import { type PermissionState, registerPlugin } from "@capacitor/core";

export interface ThreadlinesShellPlugin {
  /** Starts (or updates) the foreground service that keeps the app's connections open. */
  startKeepAlive(options: { title: string; text: string }): Promise<void>;
  stopKeepAlive(): Promise<void>;
  /** Whether Android lets the app use the network freely while the screen is off. */
  isIgnoringBatteryOptimizations(): Promise<{ value: boolean }>;
  /** Asks Android to stop optimizing the app's battery use (a system prompt). */
  requestIgnoreBatteryOptimizations(): Promise<void>;
  /**
   * Android 17+ asks before an app reaches the local network, and counts the
   * tailnet's 100.x addresses can count as local: without it direct connections fail.
   */
  checkLocalNetwork(): Promise<{ state: PermissionState }>;
  requestLocalNetwork(): Promise<{ state: PermissionState }>;
  /** Opens the app's notification settings page. */
  openNotificationSettings(): Promise<void>;
}

export const ThreadlinesShell = registerPlugin<ThreadlinesShellPlugin>("ThreadlinesShell");

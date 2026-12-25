/**
 * The Android app (apps/mobile) bundles this web UI in a native shell. The
 * build sets VITE_NATIVE_SHELL, so every native-only path is a compile-time
 * branch: the browser, hosted and desktop builds drop it entirely.
 */
export const IS_NATIVE_SHELL = import.meta.env.VITE_NATIVE_SHELL === "android";

/** True only inside the Android app with its native bridge present. */
export function hasNativeBridge(): boolean {
  if (!IS_NATIVE_SHELL) return false;
  const capacitor = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } })
    .Capacitor;
  return capacitor?.isNativePlatform?.() === true;
}

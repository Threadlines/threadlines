/**
 * The Android app's components, for the shared screens that show them. Each is
 * null outside the Android build, where the constant check drops the lazy
 * import and none of the native plugins reach the bundle.
 */
import { lazy, Suspense } from "react";

import { IS_NATIVE_SHELL } from "./platform";

const NativeAlertsRuntimeLazy = IS_NATIVE_SHELL
  ? lazy(() => import("./NativeAlertsRuntime").then((m) => ({ default: m.NativeAlertsRuntime })))
  : null;
const NativeAlertsSettingsLazy = IS_NATIVE_SHELL
  ? lazy(() =>
      import("./NativeAlertsSettings").then((m) => ({ default: m.NativeAlertsSettingsSection })),
    )
  : null;
const NativePairingActionsLazy = IS_NATIVE_SHELL
  ? lazy(() => import("./NativePairingActions").then((m) => ({ default: m.NativePairingActions })))
  : null;

export function NativeAlertsRuntimeSlot() {
  if (!NativeAlertsRuntimeLazy) return null;
  return (
    <Suspense fallback={null}>
      <NativeAlertsRuntimeLazy />
    </Suspense>
  );
}

export function NativeAlertsSettingsSlot() {
  if (!NativeAlertsSettingsLazy) return null;
  return (
    <Suspense fallback={null}>
      <NativeAlertsSettingsLazy />
    </Suspense>
  );
}

export function NativePairingActionsSlot() {
  if (!NativePairingActionsLazy) return null;
  return (
    <Suspense fallback={null}>
      <NativePairingActionsLazy />
    </Suspense>
  );
}

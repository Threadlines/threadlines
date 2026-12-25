/**
 * The Android app's own switches (Settings › General › Phone alerts in the
 * app). Kept on the phone: they are about this phone, not any computer.
 */
import { create } from "zustand";

export interface NativeAlertKinds {
  /** A thread waits for an approval, an answer or a plan review. */
  readonly needsYou: boolean;
  /** A turn finished. */
  readonly finished: boolean;
  /** A turn failed. */
  readonly failed: boolean;
}

export interface NativeSettings {
  readonly alertsEnabled: boolean;
  readonly kinds: NativeAlertKinds;
  /**
   * Keep the connections open while the app is in the background (a quiet
   * ongoing notification), so alerts arrive with the screen off.
   */
  readonly stayConnected: boolean;
  /** A short vibration when an alert arrives while the app is open. */
  readonly haptics: boolean;
}

const STORAGE_KEY = "threadlines:native-settings:v1";

const DEFAULTS: NativeSettings = {
  alertsEnabled: true,
  kinds: { needsYou: true, finished: true, failed: true },
  stayConnected: true,
  haptics: true,
};

function readStored(): NativeSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as
      | (Partial<Omit<NativeSettings, "kinds">> & { kinds?: Partial<NativeAlertKinds> })
      | null;
    if (parsed === null || typeof parsed !== "object") return DEFAULTS;
    return {
      alertsEnabled: parsed.alertsEnabled !== false,
      kinds: {
        needsYou: parsed.kinds?.needsYou !== false,
        finished: parsed.kinds?.finished !== false,
        failed: parsed.kinds?.failed !== false,
      },
      stayConnected: parsed.stayConnected !== false,
      haptics: parsed.haptics !== false,
    };
  } catch {
    return DEFAULTS;
  }
}

interface NativeSettingsStore extends NativeSettings {
  readonly update: (
    patch: Partial<Omit<NativeSettings, "kinds">> & {
      kinds?: Partial<NativeAlertKinds>;
    },
  ) => void;
}

export const useNativeSettings = create<NativeSettingsStore>((set, get) => ({
  ...readStored(),
  update: (patch) => {
    const current = get();
    const next: NativeSettings = {
      alertsEnabled: patch.alertsEnabled ?? current.alertsEnabled,
      kinds: { ...current.kinds, ...patch.kinds },
      stayConnected: patch.stayConnected ?? current.stayConnected,
      haptics: patch.haptics ?? current.haptics,
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage full or blocked: the switch still holds for this session.
    }
    set(next);
  },
}));

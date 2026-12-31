import { describeThisBrowser } from "./relayDevice";

/** Android keyboards can emit Enter during text entry, even when the phone is in landscape. */
export function composerSendShortcutsEnabled(): boolean {
  return describeThisBrowser().platform !== "Android";
}

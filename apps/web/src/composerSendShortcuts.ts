import { describeThisBrowser } from "./relayDevice";

/** Whether Enter sends on its own. Android keyboards can emit it during text entry, even when the phone is in landscape. */
export function plainEnterSends(): boolean {
  return describeThisBrowser().platform !== "Android";
}

/**
 * Whether this Enter press sends. Android needs Ctrl or Cmd held; Shift always
 * adds a line. An input method's Enter only picks its word (Safari reports it
 * as key 229, with the composition already over).
 */
export function enterSends(
  event: Pick<KeyboardEvent, "shiftKey" | "metaKey" | "ctrlKey" | "isComposing" | "keyCode">,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  return !event.shiftKey && (plainEnterSends() || event.metaKey || event.ctrlKey);
}

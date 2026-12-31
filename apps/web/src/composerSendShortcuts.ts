import { describeThisBrowser } from "./relayDevice";

/**
 * Whether Enter sends on its own. On an iPhone or Android it adds a line, as
 * in other phone apps, and the send button sends. Going by the browser keeps
 * the rule the same in landscape. An iPad often has a real keyboard, so there
 * Enter sends.
 */
export function plainEnterSends(): boolean {
  const { platform } = describeThisBrowser();
  return platform !== "Android" && platform !== "iOS";
}

/**
 * Whether this Enter press sends. Phones need Ctrl or Cmd held; Shift always
 * adds a line. An input method's Enter only picks its word (Safari reports it
 * as key 229, with the composition already over).
 */
export function enterSends(
  event: Pick<KeyboardEvent, "shiftKey" | "metaKey" | "ctrlKey" | "isComposing" | "keyCode">,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  return !event.shiftKey && (plainEnterSends() || event.metaKey || event.ctrlKey);
}

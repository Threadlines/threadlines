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

/** Whether this Enter press sends. Phones need Ctrl or Cmd held; Shift always adds a line. */
export function enterSends(
  event: Pick<KeyboardEvent, "shiftKey" | "metaKey" | "ctrlKey">,
): boolean {
  return !event.shiftKey && (plainEnterSends() || event.metaKey || event.ctrlKey);
}

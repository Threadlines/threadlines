/**
 * Whether an input method (Japanese, Chinese and Korean typing) has this key
 * press, so its Enter only picks a word. Safari reports it as key 229, with
 * the composition already over.
 */
export function isInputMethodKey(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return event.isComposing || event.keyCode === 229;
}

/**
 * A value as one line of JSON. Node's readline also ends a line at U+2028 and
 * U+2029, which JSON leaves as they are.
 */
export function toJsonLine(value: unknown): string {
  const json = JSON.stringify(value)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `${json}\n`;
}

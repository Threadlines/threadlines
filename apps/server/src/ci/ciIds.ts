/**
 * Ids for hosts that have a UUID or a name where the page needs a number
 * (`CiId`). 64 bits fit its 20 digits. They only go one way: the provider reads
 * the host's list again and takes the entry with the same id.
 */
const asId = (bits: bigint) => BigInt.asUintN(64, bits).toString();

const UUID = /^\{?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})\}?$/iu;

/** Null when it isn't a UUID. Both halves count: name-based UUIDs can share either one. */
export function ciIdFromUuid(uuid: string): string | null {
  const parts = UUID.exec(uuid.trim());
  if (parts === null) return null;
  const digits = parts.slice(1).join("");
  return asId(BigInt(`0x${digits.slice(0, 16)}`) ^ BigInt(`0x${digits.slice(16)}`));
}

/** FNV-1a over the name's UTF-8 bytes. */
export function ciIdFromName(name: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(name)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return asId(hash);
}

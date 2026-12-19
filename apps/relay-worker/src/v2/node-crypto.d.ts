// The worker enables nodejs_compat but doesn't include the Node ambient types.
// HostCore uses only synchronous SHA-256 to index endpoint history.
declare module "node:crypto" {
  export function createHash(algorithm: "sha256"): {
    update(value: string): { digest(encoding: "hex"): string };
  };
}

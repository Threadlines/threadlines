/**
 * File calls that see `.asar` files as the files they are.
 *
 * The desktop app runs the server on Electron, whose `fs` shows an `.asar` as
 * a folder that changed just now and can't be emptied. Electron's own package
 * holds one, so deleting `node_modules` with that `fs` stops halfway. The
 * `process.noAsar` switch is no way out: the server itself loads from one.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";

type NodeFsPromises = typeof NodeFs;

export function pickPlainFs(host: Pick<NodeJS.Process, "versions" | "getBuiltinModule">) {
  if (!host.versions.electron) return NodeFs;
  const original = host.getBuiltinModule("original-fs") as unknown as
    | { readonly promises: NodeFsPromises }
    | undefined;
  return original?.promises ?? NodeFs;
}

export const PlainFs: NodeFsPromises = pickPlainFs(process);

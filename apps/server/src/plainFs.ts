// @effect-diagnostics nodeBuiltinImport:off
/**
 * node:fs as it is outside Electron. The desktop app runs the server in
 * Electron, whose own node:fs shows an .asar file as a folder of what is
 * packed in it. Deleting a folder that holds one fails there, and every
 * project with Electron installed has one.
 */
import type * as Fs from "node:fs";
import * as NodeFs from "node:fs/promises";

const original = process.versions.electron
  ? (process.getBuiltinModule("original-fs") as typeof Fs | undefined)
  : undefined;

export const PlainFs: Pick<typeof NodeFs, "lstat" | "rm"> = original?.promises ?? NodeFs;

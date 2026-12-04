// @effect-diagnostics nodeBuiltinImport:off - pure path construction for per-instance SDK state
/**
 * Filesystem layout for Threadlines' managed `@cursor/sdk` runtime and per-instance
 * credentials and local agent stores.
 *
 * Layout under `<stateDir>`:
 *
 *   tools/cursor-sdk/
 *     versions/<releaseId>/payload/node_modules/@cursor/sdk/...
 *     workers/worker-<sha256[0:16]>.mjs
 *     compile-cache/<nodeVersion>-<sdkVersion>/
 *   provider-auth/cursor/<instanceId>/auth.json   (0700 dir, 0600 file)
 *   provider-sessions/cursor/<instanceId>/        (per-agent local store root)
 *
 * @module provider/cursorSdk/CursorSdkPaths
 */
import * as NodePath from "node:path";

const TOOLS_SUBDIR = "cursor-sdk";

/** Root of the managed `@cursor/sdk` runtime store (`<stateDir>/tools/cursor-sdk`). */
export function cursorSdkToolsDir(stateDir: string): string {
  return NodePath.join(stateDir, "tools", TOOLS_SUBDIR);
}

/** Directory where materialized worker scripts live (outside Electron `app.asar`). */
export function cursorSdkWorkersDir(stateDir: string): string {
  return NodePath.join(cursorSdkToolsDir(stateDir), "workers");
}

/** Root of V8 compile caches for `@cursor/sdk` worker processes. */
export function cursorSdkCompileCacheRoot(stateDir: string): string {
  return NodePath.join(cursorSdkToolsDir(stateDir), "compile-cache");
}

/** Per-version V8 compile cache folder for the worker's managed Node + SDK version. */
export function cursorSdkCompileCacheDir(
  stateDir: string,
  nodeVersion: string,
  sdkVersion: string,
): string {
  const safeNode = nodeVersion.replace(/[^A-Za-z0-9._-]/gu, "_");
  const safeSdk = sdkVersion.replace(/[^A-Za-z0-9._-]/gu, "_");
  return NodePath.join(cursorSdkCompileCacheRoot(stateDir), `${safeNode}-${safeSdk}`);
}

/** Root holding per-instance auth directories (`<stateDir>/provider-auth/cursor`). */
export function cursorSdkAuthRoot(stateDir: string): string {
  return NodePath.join(stateDir, "provider-auth", "cursor");
}

/** Root holding per-instance local agent stores (`<stateDir>/provider-sessions/cursor`). */
export function cursorSdkSessionsRoot(stateDir: string): string {
  return NodePath.join(stateDir, "provider-sessions", "cursor");
}

export interface CursorSdkInstancePaths {
  readonly authDir: string;
  readonly authFile: string;
  readonly sessionsDir: string;
}

/** Isolated credential and session paths owned by one Cursor SDK provider instance. */
export function cursorSdkInstancePaths(
  stateDir: string,
  instanceId: string,
): CursorSdkInstancePaths {
  const authDir = NodePath.join(cursorSdkAuthRoot(stateDir), instanceId);
  return {
    authDir,
    authFile: NodePath.join(authDir, "auth.json"),
    sessionsDir: NodePath.join(cursorSdkSessionsRoot(stateDir), instanceId),
  };
}

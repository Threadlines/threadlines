import { execFile } from "node:child_process";

/**
 * Whether the login session of this user is locked, going by the list of
 * sessions in `ioreg -n Root -d1 -a`. Each user logged in has an entry there,
 * and macOS leaves the lock key out of one that isn't locked.
 */
export function isSessionLocked(registry: string, userId: number): boolean {
  const start = registry.indexOf("<key>IOConsoleUsers</key>");
  if (start < 0) return false;
  const user = new RegExp(`<key>kCGSSessionUserIDKey</key>\\s*<integer>${userId}</integer>`);
  return registry
    .slice(start, registry.indexOf("</array>", start))
    .split("</dict>")
    .some(
      (session) =>
        user.test(session) && /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(session),
    );
}

/** Asks macOS whether the screen is locked. False when it doesn't say, and on another system. */
export function readMacScreenLock(): Promise<boolean> {
  const userId = process.getuid?.();
  if (process.platform !== "darwin" || userId === undefined) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "/usr/sbin/ioreg",
      ["-n", "Root", "-d1", "-a"],
      { timeout: 2_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error === null && isSessionLocked(stdout, userId)),
    );
  });
}

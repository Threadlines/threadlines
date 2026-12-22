/**
 * The server is packed twice from the same source:
 *
 * - `dist` leaves most libraries as imports. The npm package, development, and
 *   the macOS and Linux apps use it.
 * - `dist-bundled` carries every library it can in its own files. The Windows
 *   app uses it: opening and compiling several hundred small files took about
 *   half of the server's load time there.
 */
export const SERVER_DIST_DIR = "dist";
export const BUNDLED_SERVER_DIST_DIR = "dist-bundled";

/** Loads native code from its own folder, so it cannot go in a bundle. */
const NATIVE_SERVER_DEPENDENCIES = ["node-pty"];

/** Only loaded when the server runs on Bun. The desktop app runs it on Node. */
const BUN_SERVER_DEPENDENCIES = ["@effect/platform-bun", "@effect/sql-sqlite-bun"];

/**
 * The packages `dist-bundled` may still import. The build fails on any other.
 * It does not look at `require`: a package that is installed gets included, and
 * one that is not (the `ws` library's optional native helpers) stays optional.
 */
export const BUNDLED_SERVER_IMPORTS: ReadonlyArray<string> = [
  ...NATIVE_SERVER_DEPENDENCIES,
  ...BUN_SERVER_DEPENDENCIES,
];

function isFromPackage(id: string, packageName: string): boolean {
  return id === packageName || id.startsWith(`${packageName}/`);
}

/** Whether `dist-bundled` leaves this import alone instead of including it. */
export function isImportedByBundledServer(id: string): boolean {
  return BUNDLED_SERVER_IMPORTS.some((packageName) => isFromPackage(id, packageName));
}

/** The server dependencies a desktop app has to install beside the server. */
export function desktopServerDependencies<T>(
  dependencies: Readonly<Record<string, T>>,
  options: { readonly bundledServer: boolean },
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(dependencies).filter(([name]) =>
      options.bundledServer
        ? NATIVE_SERVER_DEPENDENCIES.includes(name)
        : !BUN_SERVER_DEPENDENCIES.includes(name),
    ),
  );
}

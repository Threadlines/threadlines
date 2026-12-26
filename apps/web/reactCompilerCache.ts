import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CACHE_SCHEMA_VERSION = "v1";
const JSX_FILE_PATTERN = /\.[jt]sx(?:$|\?)/u;
// React Compiler only compiles components (JSX / createElement / forwardRef / memo)
// and hooks (use[A-Z0-9]). @vitejs/plugin-react's default code filter includes
// `\b[A-Z]`, which matches every TypeScript file with any capitalized identifier
// or comment and sends pure logic `.ts` files through Babel for zero output.
const NON_JSX_REACT_COMPILER_CODE =
  /\buse[A-Z0-9]|\b(?:forwardRef|memo|createElement|jsx|jsxs)\b|['"]use memo['"]/u;

const requireFromWeb = createRequire(import.meta.url);
const selfPath = fileURLToPath(import.meta.url);
const defaultCacheDir = resolve(dirname(selfPath), "node_modules/.vite/react-compiler-cache");

interface TransformResult {
  readonly code: string;
  readonly map?: unknown;
}

type CachedEntry =
  | { readonly k: "n" }
  | { readonly k: "r"; readonly code: string; readonly map?: unknown };

interface ResolvedPackage {
  readonly version: string;
  readonly dir: string;
}

function resolvePackageInfo(
  packageName: string,
  searchPaths: ReadonlyArray<string>,
): ResolvedPackage {
  // Walk up from the resolved entry file instead of requiring `<pkg>/package.json`,
  // because packages with strict `exports` maps (like `@rolldown/plugin-babel` and
  // `@vitejs/plugin-react`) reject `./package.json` with ERR_PACKAGE_PATH_NOT_EXPORTED.
  let dir = dirname(requireFromWeb.resolve(packageName, { paths: [...searchPaths] }));
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly name?: string;
        readonly version?: string;
      };
      if (parsed.name === packageName && typeof parsed.version === "string") {
        return { version: parsed.version, dir };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not resolve package.json version for ${packageName}`);
    }
    dir = parent;
  }
}

function buildCacheNamespace(configFingerprint: string): string {
  const webDir = dirname(selfPath);
  const pluginBabel = resolvePackageInfo("@rolldown/plugin-babel", [webDir]);
  const pluginReact = resolvePackageInfo("@vitejs/plugin-react", [webDir]);
  const babelCore = resolvePackageInfo("@babel/core", [pluginBabel.dir, webDir]);
  const reactCompiler = resolvePackageInfo("babel-plugin-react-compiler", [
    pluginReact.dir,
    webDir,
  ]);
  const babelParser = resolvePackageInfo("@babel/parser", [babelCore.dir, webDir]);
  const babelGenerator = resolvePackageInfo("@babel/generator", [babelCore.dir, webDir]);
  const babelTraverse = resolvePackageInfo("@babel/traverse", [babelCore.dir, webDir]);
  const babelTypes = resolvePackageInfo("@babel/types", [babelCore.dir, webDir]);
  const babelHelpers = resolvePackageInfo("@babel/helpers", [babelCore.dir, webDir]);

  const versions = {
    schema: CACHE_SCHEMA_VERSION,
    pluginBabel: pluginBabel.version,
    pluginReact: pluginReact.version,
    babelCore: babelCore.version,
    reactCompiler: reactCompiler.version,
    babelParser: babelParser.version,
    babelGenerator: babelGenerator.version,
    babelTraverse: babelTraverse.version,
    babelTypes: babelTypes.version,
    babelHelpers: babelHelpers.version,
    filter: NON_JSX_REACT_COMPILER_CODE.source,
    configFingerprint,
    // Include this helper's own source so cache-logic edits invalidate old entries.
    selfHash: createHash("sha256").update(readFileSync(selfPath)).digest("hex"),
  };

  return createHash("sha256").update(JSON.stringify(versions)).digest("hex").slice(0, 16);
}

function isDiskCacheEnabled(): boolean {
  const raw = process.env.THREADLINES_REACT_COMPILER_CACHE?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

function readCachedEntry(
  entryPath: string,
): { readonly hit: false } | { readonly hit: true; readonly value: TransformResult | undefined } {
  try {
    const parsed = JSON.parse(readFileSync(entryPath, "utf8")) as CachedEntry;
    if (parsed.k === "n") {
      return { hit: true, value: undefined };
    }
    if (parsed.k === "r" && typeof parsed.code === "string") {
      return {
        hit: true,
        value:
          parsed.map !== undefined ? { code: parsed.code, map: parsed.map } : { code: parsed.code },
      };
    }
    return { hit: false };
  } catch {
    return { hit: false };
  }
}

let writeCounter = 0;

function writeCachedEntry(entryPath: string, value: TransformResult | null | undefined): void {
  const payload: CachedEntry =
    value && typeof value === "object" && typeof value.code === "string"
      ? value.map !== undefined
        ? { k: "r", code: value.code, map: value.map }
        : { k: "r", code: value.code }
      : { k: "n" };
  const dir = dirname(entryPath);
  const tmpPath = `${entryPath}.${process.pid}.${(writeCounter += 1)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(payload));
    renameSync(tmpPath, entryPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore best-effort cleanup errors.
    }
  }
}

type TransformHandler = (
  this: { readonly environment?: { readonly name?: string } },
  code: string,
  id: string,
  opts?: unknown,
) => Promise<unknown> | unknown;

interface CacheableTransformPlugin {
  transform?: TransformHandler | { handler: TransformHandler; filter?: unknown };
}

/**
 * Wraps `@rolldown/plugin-babel` (React Compiler) with:
 * 1. A non-JSX fast-skip for `.ts`/`.js` files that contain no hooks or React
 *    component factories (skipping ~53% of `.ts` files with identical output).
 * 2. A content-addressed disk cache under `node_modules/.vite/react-compiler-cache`
 *    keyed by compiler versions, config fingerprint, environment, module id,
 *    and input source hash (so build and serve share identical entries).
 */
export async function withReactCompilerCache<P extends object>(
  pluginPromise: Promise<P> | P,
  options: {
    readonly configFingerprint: string;
    readonly cacheDir?: string;
  },
): Promise<P> {
  const inner = await pluginPromise;
  const mutable = inner as CacheableTransformPlugin;
  const originalTransform = mutable.transform;
  if (!originalTransform) {
    return inner;
  }

  const originalHandler =
    typeof originalTransform === "function" ? originalTransform : originalTransform.handler;
  const cacheDir = options.cacheDir ?? defaultCacheDir;
  const namespace = buildCacheNamespace(options.configFingerprint);
  const diskCacheEnabled = isDiskCacheEnabled();

  const wrappedHandler: TransformHandler = async function wrappedTransform(code, id, opts) {
    if (!JSX_FILE_PATTERN.test(id) && !NON_JSX_REACT_COMPILER_CODE.test(code)) {
      return undefined;
    }
    if (!diskCacheEnabled) {
      return originalHandler.call(this, code, id, opts);
    }

    const envName = this.environment?.name ?? "";
    // babel-plugin-react-compiler enables HMR cache-reset code only when
    // NODE_ENV === "development". Production builds (`production`) and Vitest
    // browser tests (`test`) compile identically and share cache entries.
    const compilerMode = `${process.env.NODE_ENV === "development" ? "dev" : "prod"}:${process.env.BABEL_ENV ?? ""}`;
    const hash = createHash("sha256")
      .update(namespace)
      .update("\0")
      .update(envName)
      .update("\0")
      .update(compilerMode)
      .update("\0")
      .update(id)
      .update("\0")
      .update(code)
      .digest("hex");
    const entryPath = join(cacheDir, namespace, hash.slice(0, 2), `${hash}.json`);
    const cached = readCachedEntry(entryPath);
    if (cached.hit) {
      return cached.value;
    }

    const result = await originalHandler.call(this, code, id, opts);
    if (result === null || result === undefined) {
      writeCachedEntry(entryPath, undefined);
    } else if (typeof result === "object" && "code" in result && typeof result.code === "string") {
      writeCachedEntry(entryPath, {
        code: result.code,
        ...("map" in result && result.map !== undefined ? { map: result.map } : {}),
      });
    }
    return result;
  };

  // Mutate the freshly created plugin instance in place so internal closures
  // inside `@rolldown/plugin-babel` (which assign `plugin.transform.filter`
  // during `configResolved`) update the exact hook object Vite inspects.
  if (typeof originalTransform === "function") {
    mutable.transform = wrappedHandler;
  } else {
    originalTransform.handler = wrappedHandler;
  }
  return inner;
}

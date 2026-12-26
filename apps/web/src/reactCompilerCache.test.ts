import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withReactCompilerCache } from "../reactCompilerCache";

describe("withReactCompilerCache", () => {
  const tempDirs: string[] = [];
  let savedCacheEnv: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedBabelEnv: string | undefined;

  beforeEach(() => {
    savedCacheEnv = process.env.THREADLINES_REACT_COMPILER_CACHE;
    savedNodeEnv = process.env.NODE_ENV;
    savedBabelEnv = process.env.BABEL_ENV;
    delete process.env.THREADLINES_REACT_COMPILER_CACHE;
    delete process.env.BABEL_ENV;
  });

  afterEach(() => {
    if (savedCacheEnv === undefined) {
      delete process.env.THREADLINES_REACT_COMPILER_CACHE;
    } else {
      process.env.THREADLINES_REACT_COMPILER_CACHE = savedCacheEnv;
    }
    if (savedNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = savedNodeEnv;
    }
    if (savedBabelEnv === undefined) {
      delete process.env.BABEL_ENV;
    } else {
      process.env.BABEL_ENV = savedBabelEnv;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempCacheDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "threadlines-rc-cache-"));
    tempDirs.push(dir);
    return dir;
  };

  it("skips non-JSX modules without hooks or React component factories", async () => {
    const cacheDir = makeTempCacheDir();
    const innerHandler = vi.fn(async (code: string, _id: string) => ({
      code: `/*compiled*/${code}`,
    }));
    const plugin = await withReactCompilerCache(
      { transform: { handler: innerHandler } },
      { configFingerprint: "cfg-1", cacheDir },
    );

    const ctx = { environment: { name: "client" } };
    const skipped = await plugin.transform.handler.call(
      ctx,
      "export function add(a: number, b: number) { return a + b; }",
      "/repo/apps/web/src/math.ts",
    );
    expect(skipped).toBeUndefined();
    expect(innerHandler).not.toHaveBeenCalled();

    const hookResult = await plugin.transform.handler.call(
      ctx,
      "export function useCounter() { return 1; }",
      "/repo/apps/web/src/useCounter.ts",
    );
    expect(hookResult).toEqual({ code: "/*compiled*/export function useCounter() { return 1; }" });
    expect(innerHandler).toHaveBeenCalledTimes(1);
  });

  it("reuses cached transforms across plugin instances and invalidates on source or config change", async () => {
    const cacheDir = makeTempCacheDir();
    const ctx = { environment: { name: "client" } };
    const id = "/repo/apps/web/src/Widget.tsx";
    const sourceV1 = "export function Widget() { return <div />; }";
    const sourceV2 = "export function Widget() { return <span />; }";

    const handler1 = vi.fn(async (code: string, _id: string) => ({
      code: `/*v1*/${code}`,
      map: { version: 3 },
    }));
    const plugin1 = await withReactCompilerCache(
      { transform: { handler: handler1 } },
      { configFingerprint: "cfg-a", cacheDir },
    );
    const first = await plugin1.transform.handler.call(ctx, sourceV1, id);
    expect(first).toEqual({ code: `/*v1*/${sourceV1}`, map: { version: 3 } });
    expect(handler1).toHaveBeenCalledTimes(1);

    // Second instance with same config and source hits disk cache without calling inner Babel handler.
    const handler2 = vi.fn(async (code: string, _id: string) => ({
      code: `/*should-not-run*/${code}`,
    }));
    const plugin2 = await withReactCompilerCache(
      { transform: { handler: handler2 } },
      { configFingerprint: "cfg-a", cacheDir },
    );
    expect(await plugin2.transform.handler.call(ctx, sourceV1, id)).toEqual(first);
    expect(handler2).not.toHaveBeenCalled();

    // Source change misses cache.
    const changedSource = await plugin2.transform.handler.call(ctx, sourceV2, id);
    expect(changedSource).toEqual({ code: `/*should-not-run*/${sourceV2}` });
    expect(handler2).toHaveBeenCalledTimes(1);

    // Config fingerprint change misses cache even for the original source.
    const handler3 = vi.fn(async (code: string, _id: string) => ({ code: `/*cfg-b*/${code}` }));
    const plugin3 = await withReactCompilerCache(
      { transform: { handler: handler3 } },
      { configFingerprint: "cfg-b", cacheDir },
    );
    expect(await plugin3.transform.handler.call(ctx, sourceV1, id)).toEqual({
      code: `/*cfg-b*/${sourceV1}`,
    });
    expect(handler3).toHaveBeenCalledTimes(1);
  });

  it("isolates development transforms from production/test transforms while sharing production and test", async () => {
    const cacheDir = makeTempCacheDir();
    const ctx = { environment: { name: "client" } };
    const id = "/repo/apps/web/src/Counter.tsx";
    const source = "export function Counter() { return <button />; }";

    process.env.NODE_ENV = "development";
    const devHandler = vi.fn(async (code: string, _id: string) => ({ code: `/*dev*/${code}` }));
    const devPlugin = await withReactCompilerCache(
      { transform: { handler: devHandler } },
      { configFingerprint: "cfg-mode", cacheDir },
    );
    expect(await devPlugin.transform.handler.call(ctx, source, id)).toEqual({
      code: `/*dev*/${source}`,
    });

    process.env.NODE_ENV = "production";
    const prodHandler = vi.fn(async (code: string, _id: string) => ({ code: `/*prod*/${code}` }));
    const prodPlugin = await withReactCompilerCache(
      { transform: { handler: prodHandler } },
      { configFingerprint: "cfg-mode", cacheDir },
    );
    expect(await prodPlugin.transform.handler.call(ctx, source, id)).toEqual({
      code: `/*prod*/${source}`,
    });
    expect(prodHandler).toHaveBeenCalledTimes(1);

    process.env.NODE_ENV = "test";
    const testHandler = vi.fn(async (code: string, _id: string) => ({
      code: `/*should-hit-prod*/${code}`,
    }));
    const testPlugin = await withReactCompilerCache(
      { transform: { handler: testHandler } },
      { configFingerprint: "cfg-mode", cacheDir },
    );
    expect(await testPlugin.transform.handler.call(ctx, source, id)).toEqual({
      code: `/*prod*/${source}`,
    });
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("bypasses disk caching when THREADLINES_REACT_COMPILER_CACHE=0", async () => {
    process.env.THREADLINES_REACT_COMPILER_CACHE = "0";
    const cacheDir = makeTempCacheDir();
    const ctx = { environment: { name: "client" } };
    const id = "/repo/apps/web/src/Plain.tsx";
    const source = "export function Plain() { return <div />; }";

    const handler = vi.fn(async (code: string, _id: string) => ({ code: `/*uncached*/${code}` }));
    const plugin = await withReactCompilerCache(
      { transform: { handler } },
      { configFingerprint: "cfg-off", cacheDir },
    );
    await plugin.transform.handler.call(ctx, source, id);
    await plugin.transform.handler.call(ctx, source, id);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

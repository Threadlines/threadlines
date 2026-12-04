import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vitest";

import {
  type ManagedNode,
  type ManagedNodePaths,
  type ManagedNodePlatformRelease,
  managedNodeReleaseFor,
} from "../managedRuntime/ManagedNode.ts";
import {
  CURSOR_SDK_PACKAGE_NAME,
  CURSOR_SDK_PEER_ZOD_VERSION,
  CURSOR_SDK_PINNED_VERSION,
  cursorSdkPlatformPackageFor,
  isCursorSdkPlatformSupported,
  makeCursorSdkRuntime,
} from "./CursorSdkRuntime.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFS.rm(dir, { recursive: true, force: true })),
  );
});

function makeFakeNode(release: ManagedNodePlatformRelease): {
  readonly manager: ManagedNode;
  readonly paths: ManagedNodePaths;
  setInstalled: (value: boolean) => void;
} {
  let installed = true;
  const paths: ManagedNodePaths = {
    version: release.version,
    releaseId: release.asset.sha256.slice(0, 16),
    node: process.execPath,
    npmCli: "/fake/npm-cli.js",
    binDir: NodePath.dirname(process.execPath),
  };
  const manager: ManagedNode = {
    installed: Effect.sync(() => (installed ? paths : undefined)),
    install: () =>
      Effect.sync(() => {
        installed = true;
        return paths;
      }),
    acquire: Effect.sync(() => paths),
    prune: Effect.void,
    remove: Effect.sync(() => {
      installed = false;
    }),
  };
  return {
    manager,
    paths,
    setInstalled: (v) => {
      installed = v;
    },
  };
}

async function populateFakeSdkPayload(
  cwd: string,
  options: {
    readonly sdkVersion: string;
    readonly platformPackage: string;
    readonly omitPlatformPkg?: boolean;
    readonly omitZod?: boolean;
  },
): Promise<void> {
  const sdkDir = NodePath.join(cwd, "node_modules", "@cursor", "sdk", "dist", "esm");
  await NodeFS.mkdir(sdkDir, { recursive: true });
  await NodeFS.writeFile(
    NodePath.join(cwd, "node_modules", "@cursor", "sdk", "package.json"),
    JSON.stringify({ name: CURSOR_SDK_PACKAGE_NAME, version: options.sdkVersion }),
  );
  await NodeFS.writeFile(NodePath.join(sdkDir, "index.js"), "export const ok = true;\n");

  if (!options.omitZod) {
    const zodDir = NodePath.join(cwd, "node_modules", "zod");
    await NodeFS.mkdir(zodDir, { recursive: true });
    await NodeFS.writeFile(
      NodePath.join(zodDir, "package.json"),
      JSON.stringify({ name: "zod", version: CURSOR_SDK_PEER_ZOD_VERSION }),
    );
  }

  if (!options.omitPlatformPkg) {
    const platDir = NodePath.join(cwd, "node_modules", ...options.platformPackage.split("/"));
    await NodeFS.mkdir(NodePath.join(platDir, "bin"), { recursive: true });
    await NodeFS.writeFile(
      NodePath.join(platDir, "package.json"),
      JSON.stringify({
        name: options.platformPackage,
        version: options.sdkVersion,
        bin: { rg: "./bin/rg" },
        publishConfig: { executableFiles: ["bin/cursorsandbox"] },
      }),
    );
    await NodeFS.writeFile(NodePath.join(platDir, "bin", "rg"), "#!/bin/sh\n");
    await NodeFS.writeFile(NodePath.join(platDir, "bin", "cursorsandbox"), "#!/bin/sh\n");
  }

  await NodeFS.writeFile(
    NodePath.join(cwd, "package.json"),
    JSON.stringify({
      dependencies: {
        [CURSOR_SDK_PACKAGE_NAME]: options.sdkVersion,
        zod: CURSOR_SDK_PEER_ZOD_VERSION,
      },
    }),
  );
  await NodeFS.writeFile(
    NodePath.join(cwd, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: {} }),
  );
}

describe("CursorSdkRuntime", () => {
  it("reports supported and unsupported platform/arch pairs accurately", () => {
    expect(cursorSdkPlatformPackageFor("darwin", "arm64")).toBe("@cursor/sdk-darwin-arm64");
    expect(cursorSdkPlatformPackageFor("darwin", "x64")).toBe("@cursor/sdk-darwin-x64");
    expect(cursorSdkPlatformPackageFor("linux", "arm64")).toBe("@cursor/sdk-linux-arm64");
    expect(cursorSdkPlatformPackageFor("linux", "x64")).toBe("@cursor/sdk-linux-x64");
    expect(cursorSdkPlatformPackageFor("win32", "x64")).toBe("@cursor/sdk-win32-x64");
    expect(cursorSdkPlatformPackageFor("win32", "arm64")).toBeUndefined();

    expect(isCursorSdkPlatformSupported("darwin", "arm64")).toBe(true);
    expect(isCursorSdkPlatformSupported("win32", "arm64")).toBe(false);
  });

  it("installs, verifies, leases, guards removal while leased, and removes cleanly", async () => {
    const root = await makeTempDir("cursor-sdk-runtime-");
    const toolsDir = NodePath.join(root, "tools", "cursor-sdk");
    const nodeToolsDir = NodePath.join(root, "tools", "node");
    const release = managedNodeReleaseFor("darwin", "arm64")!;
    const fakeNode = makeFakeNode(release);
    const npmCalls: Array<ReadonlyArray<string>> = [];

    const runtime = makeCursorSdkRuntime({
      toolsDir,
      nodeToolsDir,
      platform: "darwin",
      arch: "arm64",
      nodeRelease: release,
      makeNode: () => fakeNode.manager,
      runNpm: async ({ cwd, args }) => {
        npmCalls.push(args);
        if (args[0] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              name: CURSOR_SDK_PACKAGE_NAME,
              version: CURSOR_SDK_PINNED_VERSION,
              engines: { node: ">=22.13.0" },
            }),
            tail: "",
            timedOut: false,
          };
        }
        await populateFakeSdkPayload(cwd, {
          sdkVersion: CURSOR_SDK_PINNED_VERSION,
          platformPackage: "@cursor/sdk-darwin-arm64",
        });
        return { exitCode: 0, stdout: "", tail: "", timedOut: false };
      },
    });

    expect(await Effect.runPromise(runtime.installed)).toBeUndefined();

    const installedVersion = await Effect.runPromise(runtime.install());
    expect(installedVersion).toBe(CURSOR_SDK_PINNED_VERSION);
    expect(await Effect.runPromise(runtime.installed)).toBe(CURSOR_SDK_PINNED_VERSION);

    const installArgs = npmCalls.find((args) => args[0] === "install")!;
    expect(installArgs).toContain(`${CURSOR_SDK_PACKAGE_NAME}@${CURSOR_SDK_PINNED_VERSION}`);
    expect(installArgs).toContain(`zod@${CURSOR_SDK_PEER_ZOD_VERSION}`);
    expect(installArgs).toContain("--ignore-scripts=true");

    // Acquire a lease and confirm remove refuses while leased.
    const scope = await Effect.runPromise(Scope.make());
    const acquired = await Effect.runPromise(
      runtime.acquire.pipe(Effect.provideService(Scope.Scope, scope)),
    );
    expect(acquired.version).toBe(CURSOR_SDK_PINNED_VERSION);
    expect(acquired.sdkEntryPath).toContain(
      NodePath.join("@cursor", "sdk", "dist", "esm", "index.js"),
    );

    const blockedRemove = await Effect.runPromiseExit(runtime.remove);
    expect(Exit.isFailure(blockedRemove)).toBe(true);

    // Deleting a native binary makes the installation non-intact even though package.json remains.
    await NodeFS.rm(
      NodePath.join(
        acquired.payloadDir,
        "node_modules",
        "@cursor",
        "sdk-darwin-arm64",
        "bin",
        "rg",
      ),
    );
    expect(await Effect.runPromise(runtime.installed)).toBeUndefined();

    // Release lease, then remove succeeds.
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await Effect.runPromise(runtime.remove);
    expect(await Effect.runPromise(runtime.installed)).toBeUndefined();
  });

  it("rejects invalid version strings and missing native platform packages", async () => {
    const root = await makeTempDir("cursor-sdk-runtime-err-");
    const release = managedNodeReleaseFor("darwin", "arm64")!;
    const fakeNode = makeFakeNode(release);

    const runtime = makeCursorSdkRuntime({
      toolsDir: NodePath.join(root, "tools", "cursor-sdk"),
      nodeToolsDir: NodePath.join(root, "tools", "node"),
      platform: "darwin",
      arch: "arm64",
      nodeRelease: release,
      makeNode: () => fakeNode.manager,
      runNpm: async ({ cwd, args }) => {
        if (args[0] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ engines: { node: ">=22.13.0" } }),
            tail: "",
            timedOut: false,
          };
        }
        await populateFakeSdkPayload(cwd, {
          sdkVersion: CURSOR_SDK_PINNED_VERSION,
          platformPackage: "@cursor/sdk-darwin-arm64",
          omitPlatformPkg: true,
        });
        return { exitCode: 0, stdout: "", tail: "", timedOut: false };
      },
    });

    const badVersion = await Effect.runPromiseExit(runtime.install("latest"));
    expect(Exit.isFailure(badVersion)).toBe(true);

    const missingPlatformPkg = await Effect.runPromiseExit(runtime.install());
    expect(Exit.isFailure(missingPlatformPkg)).toBe(true);
    expect(await Effect.runPromise(runtime.installed)).toBeUndefined();
  });
});

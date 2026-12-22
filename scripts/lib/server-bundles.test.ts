import { assert, describe, it } from "vite-plus/test";

import { desktopServerDependencies, isImportedByBundledServer } from "./server-bundles.ts";

const dependencies = {
  "@effect/platform-bun": "1",
  "@effect/platform-node": "1",
  "@effect/sql-sqlite-bun": "1",
  effect: "1",
  "node-pty": "1",
};

describe("server bundles", () => {
  it("installs only native packages beside the bundled server", () => {
    assert.deepStrictEqual(desktopServerDependencies(dependencies, { bundledServer: true }), {
      "node-pty": "1",
    });
  });

  it("installs everything but the Bun packages beside the other one", () => {
    assert.deepStrictEqual(desktopServerDependencies(dependencies, { bundledServer: false }), {
      "@effect/platform-node": "1",
      effect: "1",
      "node-pty": "1",
    });
  });

  it("matches packages by whole name, with their subpaths", () => {
    assert.isTrue(isImportedByBundledServer("node-pty"));
    assert.isTrue(isImportedByBundledServer("@effect/platform-bun/BunServices"));
    assert.isFalse(isImportedByBundledServer("node-pty-extra"));
    assert.isFalse(isImportedByBundledServer("@effect/platform-node/NodeServices"));
  });
});

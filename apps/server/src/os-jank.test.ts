import { describe, expect, it } from "vite-plus/test";

import { fixPath } from "./os-jank.ts";

describe("fixPath", () => {
  // Claude's and Codex's installers put their command there, and a new Mac
  // does not have the folder on its PATH.
  it("looks in ~/.local/bin after the user's own folders", () => {
    const pathWith = (path: string, shellEnvironmentPrepared: boolean) => {
      const env: NodeJS.ProcessEnv = { PATH: path, HOME: "/Users/alice" };
      fixPath({ env, platform: "darwin", shellEnvironmentPrepared, readPath: () => undefined });
      return env.PATH;
    };
    expect(pathWith("/usr/bin", true)).toBe("/usr/bin:/Users/alice/.local/bin");
    expect(pathWith("/usr/bin", false)).toBe("/usr/bin:/Users/alice/.local/bin");
    expect(pathWith("/Users/alice/.local/bin:/usr/bin", true)).toBe(
      "/Users/alice/.local/bin:/usr/bin",
    );
  });
});

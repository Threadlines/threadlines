import { describe, expect, it } from "vite-plus/test";

import { makeAppleDeveloperToolsCheck } from "./appleDeveloperTools.ts";

const TOOLS = "/Library/Developer/CommandLineTools";

/** What Node throws for a command that ran and failed. */
const exited = (status: number) => Object.assign(new Error("Command failed"), { status });

describe("makeAppleDeveloperToolsCheck", () => {
  it("notices the tools soon after they are installed, and asks no more once they are", () => {
    let installed = false;
    let nowMs = 0;
    let asked = 0;
    const check = makeAppleDeveloperToolsCheck({
      readDeveloperDir: () => {
        asked += 1;
        if (!installed) throw exited(2);
        return `${TOOLS}\n`;
      },
      exists: (path) => installed && path === `${TOOLS}/usr/bin/git`,
      now: () => nowMs,
    });

    expect(check()).toBe(false);
    installed = true;
    expect(check()).toBe(false);
    nowMs = 3_000;
    expect(check()).toBe(true);
    expect(check()).toBe(true);
    expect(asked).toBe(2);
  });

  it("keeps git when the question itself breaks", () => {
    const check = makeAppleDeveloperToolsCheck({
      readDeveloperDir: () => {
        throw Object.assign(new Error("ETIMEDOUT"), { status: null });
      },
      exists: () => false,
      now: () => 0,
    });
    expect(check()).toBe(true);
  });
});

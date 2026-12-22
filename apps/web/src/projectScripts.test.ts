import { describe, expect, it } from "vite-plus/test";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  setupProjectScript,
} from "@threadlines/shared/projectScripts";

import { buildCheckTrialFixPrompt } from "@threadlines/shared/threadVerification";

import {
  asksForChecks,
  buildChecksRequest,
  commandForProjectScript,
  nextProjectScriptId,
  primaryProjectScript,
  projectScriptIdFromCommand,
  withProjectChecks,
} from "./projectScripts";

describe("projectScripts helpers", () => {
  it("builds and parses script run commands", () => {
    const command = commandForProjectScript("lint");
    expect(command).toBe("script.lint.run");
    expect(projectScriptIdFromCommand(command)).toBe("lint");
    expect(projectScriptIdFromCommand("terminal.toggle")).toBeNull();
  });

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });

  it("resolves primary and setup scripts", () => {
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "bun install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "test",
        name: "Test",
        command: "bun test",
        icon: "test" as const,
        runOnWorktreeCreate: false,
      },
    ];

    expect(primaryProjectScript(scripts)?.id).toBe("test");
    expect(setupProjectScript(scripts)?.id).toBe("setup");
  });

  it("never picks the cleanup script as the one to run", () => {
    const cleanup = {
      id: "stop-db",
      name: "Stop database",
      command: "docker compose down",
      icon: "configure" as const,
      runOnWorktreeCreate: false,
      runOnWorktreeDelete: true,
    };
    const dev = { ...cleanup, id: "dev", runOnWorktreeDelete: false };

    expect(primaryProjectScript([cleanup, dev], "stop-db")?.id).toBe("dev");
    expect(primaryProjectScript([cleanup], "stop-db")).toBeNull();
  });

  it("turns checks on together with the install step, reusing an action with the same command", () => {
    const scripts = [
      {
        id: "tests",
        name: "My tests",
        command: "npm test",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      },
    ];

    expect(
      withProjectChecks(scripts, {
        checks: [
          { name: "Typecheck", command: "npm run check", icon: "build", durationMs: 900_000 },
          { name: "Test", command: "npm test", icon: "test", durationMs: 90_000 },
        ],
        installCommand: "npm install",
      }),
    ).toEqual([
      { ...scripts[0], verifyOnTurnEnd: true, verifyMaxRetries: 2, verifyTimeoutSeconds: 270 },
      {
        id: "typecheck",
        name: "Typecheck",
        command: "npm run check",
        icon: "build",
        runOnWorktreeCreate: false,
        verifyOnTurnEnd: true,
        verifyMaxRetries: 2,
        verifyTimeoutSeconds: 600,
      },
      {
        id: "install-packages",
        name: "Install packages",
        command: "npm install",
        icon: "configure",
        runOnWorktreeCreate: true,
      },
    ]);
  });

  it("asks for help with the commands a project has, or for its first tests", () => {
    const pick = buildChecksRequest({ found: ["npm test", "npm run lint"], on: ["npm run types"] });
    expect(pick).toContain("- `npm test`\n- `npm run lint`\n\nAlready on:\n- `npm run types`");
    expect(pick).toContain("Don't write new tests yet.");
    const write = buildChecksRequest({ found: [], on: ["npm run types"] });
    expect(write).toMatch(/^Set up a few tests/);

    // The chat knows these threads by their first message.
    const failed = {
      command: "npm test",
      result: { outcome: "failed", durationMs: 1, outputTail: null, uncommittedChanges: false },
    } as const;
    for (const draft of [
      pick,
      write,
      buildCheckTrialFixPrompt({ folder: "/repo", failed: [failed] }),
      buildCheckTrialFixPrompt({ folder: "/repo", failed: [failed, failed] }),
    ]) {
      expect(asksForChecks(draft), draft).toBe(true);
    }
    expect(asksForChecks("Fix the checkout page")).toBe(false);
  });

  it("builds default runtime env for scripts", () => {
    const env = projectScriptRuntimeEnv({
      project: { cwd: "/repo" },
      worktreePath: "/repo/worktree-a",
    });

    expect(env).toMatchObject({
      THREADLINES_PROJECT_ROOT: "/repo",
      THREADLINES_WORKTREE_PATH: "/repo/worktree-a",
    });
  });

  it("allows overriding runtime env values", () => {
    const env = projectScriptRuntimeEnv({
      project: { cwd: "/repo" },
      extraEnv: {
        THREADLINES_PROJECT_ROOT: "/custom-root",
        CUSTOM_FLAG: "1",
      },
    });

    expect(env.THREADLINES_PROJECT_ROOT).toBe("/custom-root");
    expect(env.CUSTOM_FLAG).toBe("1");
    expect(env.THREADLINES_WORKTREE_PATH).toBeUndefined();
  });

  it("prefers the worktree path for script cwd resolution", () => {
    expect(
      projectScriptCwd({
        project: { cwd: "/repo" },
        worktreePath: "/repo/worktree-a",
      }),
    ).toBe("/repo/worktree-a");
    expect(
      projectScriptCwd({
        project: { cwd: "/repo" },
        worktreePath: null,
      }),
    ).toBe("/repo");
  });
});

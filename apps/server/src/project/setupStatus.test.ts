import type { OrchestrationThread } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import { setupContext, setupProcessId, setupStatus } from "./setupStatus.ts";

const thread = (state: string, payload: Record<string, unknown> = {}, worktreePath = "/checkout") =>
  ({
    worktreePath,
    messages: [],
    activities: [
      {
        kind: "setup-script." + state,
        createdAt: "2026-01-01T00:00:00Z",
        payload: { worktreePath: "/checkout", setupProcessId, ...payload },
      },
    ],
  }) as unknown as OrchestrationThread;

describe("worktree setup context", () => {
  it("warns the first agent while the script starts and exposes the result on demand", () => {
    expect(setupContext(thread("requested"))).toContain("setup_status");
    expect(setupStatus(thread("started"))).toEqual({ status: "running" });
    expect(setupStatus(thread("finished"))).toEqual({ status: "finished", exitCode: 0 });
    const failed = thread("failed", { exitCode: 2, detail: "installation failed" });
    expect(setupStatus(failed)).toEqual({
      status: "failed",
      exitCode: 2,
      detail: "installation failed",
    });
    expect(setupContext(failed)).toContain("exit code 2");
    expect(setupContext(failed)).not.toContain("installation failed");
  });
  it("tells the agent once to install again after cleanup cleared its packages", () => {
    const restored = thread("skipped", { clearedPackages: true });
    expect(setupContext(restored)).toContain("Install packages again");
    expect(setupContext({ ...restored, worktreePath: "/elsewhere" })).toBeUndefined();
    const reply = { role: "assistant", createdAt: "2026-01-01T00:01:00Z" };
    expect(
      setupContext({ ...restored, messages: [reply] } as unknown as OrchestrationThread),
    ).toBeUndefined();
    expect(setupContext(thread("skipped"))).toBeUndefined();
  });
  it("tells the agent every turn while cleared packages are still gone", () => {
    const reply = { role: "assistant", createdAt: "2026-01-01T00:01:00Z" };
    const answered = {
      ...thread("finished"),
      messages: [reply],
    } as unknown as OrchestrationThread;
    expect(setupContext(answered)).toBeUndefined();
    expect(setupContext(answered, true)).toContain("Install packages again");
    // While setup runs, waiting for it is the better advice.
    expect(setupContext(thread("started"), true)).toContain("setup_status");
    expect(setupContext(thread("started"), true)).not.toContain("Install packages again");
  });
  it("ignores a different checkout and never promises a result for an untracked script", () => {
    expect(setupStatus(thread("started", {}, "/elsewhere"))).toBeUndefined();
    expect(setupStatus(thread("skipped"))).toBeUndefined();
    expect(setupStatus(thread("started", { tracked: false }))).toEqual({ status: "unknown" });
    expect(setupStatus(thread("started", { setupProcessId: "previous" }))).toEqual({
      status: "unknown",
    });
  });
});

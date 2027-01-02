/** The desktop menu, unread badge and completion alert during scheduled checks. */
import { describe, expect, it } from "vite-plus/test";
import { createTaskbarWork } from "./taskbarStatus";

const result = {
  environmentId: "local",
  threadId: "a",
  title: "Report",
  state: "completed",
} as const;
const running = { ...result, state: "running" } as const;
const other = { ...result, environmentId: "remote" };
const previousCompletedAt = "2026-07-28T11:00:00.000Z";
const checking = new Map([["local:a", { previousCompletedAt, quiet: false }]]);
const quiet = new Map([["local:a", { previousCompletedAt, quiet: true }]]);

describe("desktop taskbar", () => {
  it("counts the earlier unread reply but lists its thread just once as running", () => {
    const work = createTaskbarWork();

    const status = work.working([result, other], [running], checking);

    expect(status).toEqual({
      checkingOnly: true,
      completedThreadCount: 2,
      threads: [other, running],
    });
  });

  it("resumes normal alert handling when ordinary work joins a scheduled check", () => {
    const work = createTaskbarWork();
    work.working([result], [running], checking);

    const status = work.working([result], [running, { ...other, state: "running" }], checking);

    expect(status.checkingOnly).toBe(false);
  });

  it("recognizes a handover to ordinary work even with the same thread and count", () => {
    const work = createTaskbarWork();
    work.working([other], [running], checking);

    const status = work.working([other], [running], new Map());

    expect(status.checkingOnly).toBe(false);
  });

  it.each([
    ["the checked thread", result],
    ["another computer's thread", other],
  ] as const)("silently restores the earlier badge for %s", (_, unread) => {
    const work = createTaskbarWork();
    work.working([unread], [running], checking);

    const status = work.settled(quiet);

    expect(status).toEqual({ notifyCompletion: false });
  });

  it("preserves the ordinary alert when a quiet check finishes last", () => {
    const work = createTaskbarWork();
    work.working([], [running, { ...other, state: "running" }], checking);
    work.working([other], [running], checking);

    const status = work.settled(quiet);

    expect(status.notifyCompletion).toBeUndefined();
  });

  it("keeps a badge quiet while the result is still being captured", () => {
    const work = createTaskbarWork();
    work.working([result], [running], checking);

    const status = work.settled(checking);

    expect(status).toEqual({ notifyCompletion: false });
  });

  it("alerts for a late finding that replaces the unread reply without changing the count", () => {
    const work = createTaskbarWork();
    work.working([result], [running], checking);
    work.settled(checking);

    const status = work.settled(new Map());

    expect(status).toEqual({ notifyCompletion: true });
  });

  it("alerts for a late finding after another thread was read and the desktop went idle", () => {
    const work = createTaskbarWork();
    work.working([], [{ ...other, state: "running" }, running], checking);
    work.settled(checking);

    const status = work.settled(new Map());

    expect(status).toEqual({ notifyCompletion: true });
  });
});

import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  checkBackThreads,
  customCadencePatch,
  DEFAULT_WEBHOOK_FORM,
  describeScheduleCall,
  emptyTaskForm,
  eventTaskAccessWarning,
  formDraft,
  formProblems,
  parseScheduleCallResult,
  taskForm,
  webhookFormWithContext,
} from "./scheduled.logic";

const ENVIRONMENT = EnvironmentId.make("environment-mac");
const PROJECT = ProjectId.make("project-1");
const NOW = new Date("2026-10-21T08:00:00.000Z");

const form = () =>
  emptyTaskForm({
    environmentId: ENVIRONMENT,
    projectId: PROJECT,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
    runtimeMode: "auto",
    timeZone: "UTC",
  });

const task = (patch: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make("task-1"),
  name: "Morning review",
  prompt: "Review yesterday's commits.",
  projectId: PROJECT,
  checkout: "local",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
  runtimeMode: "auto",
  interactionMode: "default",
  cadence: { kind: "weekdays", time: { hour: 9, minute: 0 } },
  timeZone: "UTC",
  target: { kind: "new_thread" },
  status: "active",
  error: null,
  nextRunAt: "2026-10-21T09:00:00.000Z",
  lastRun: null,
  workingRuns: 0,
  originThreadId: null,
  createdAt: "2026-10-20T08:00:00.000Z",
  updatedAt: "2026-10-20T08:00:00.000Z",
  ...patch,
});

describe("an agent's schedule calls in its chat", () => {
  const record = (
    output: string,
    live: {
      task?: ScheduledTask | null;
      waiting?: boolean;
      followed?: boolean;
      failed?: boolean;
    } = {},
  ) =>
    describeScheduleCall({
      tool: "schedule_create",
      result: parseScheduleCallResult(output),
      task: live.task ?? null,
      waiting: live.waiting ?? false,
      failed: live.failed ?? false,
      followed: live.followed ?? true,
      nowMs: NOW.getTime(),
      timeZone: "UTC",
    });
  // As a provider passes it along: JSON inside a string.
  const asked = JSON.stringify(
    JSON.stringify({
      outcome: "asked_user",
      requestId: "request-1",
      taskId: "task-1",
      name: "Morning review",
    }),
  );

  it("says the card waits, then how the user answered, from the task as it is now", () => {
    expect(record(asked, { waiting: true })).toEqual({
      heading: "Asked to schedule \u201cMorning review\u201d",
      outcome: "waiting for you",
      open: null,
    });
    const allowed = record(asked, { task: task() });
    expect(allowed.heading).toBe("Scheduled \u201cMorning review\u201d");
    expect(allowed.outcome).toMatch(/^Weekdays at 9:00.* · Next run today at 9:00/);
    expect(allowed.open).toBe("task-1");
    expect(record(asked).outcome).toBe("not scheduled");
    // A computer whose tasks this client doesn't follow: only what the call did.
    expect(record(asked, { followed: false }).outcome).toBe(null);
  });

  it("names a refusal in the user's words, and never claims a call that failed or said nothing", () => {
    expect(record('{"outcome":"off","detail":"Turned off."}')).toEqual({
      heading: "Tried to schedule a task",
      outcome: "turned off in Settings",
      open: null,
    });
    expect(record("", { failed: true })).toEqual({
      heading: "Tried to schedule a task",
      outcome: "failed",
      open: null,
    });
    expect(record("").heading).toBe("Asked to schedule a task");
  });

  // Each refusal stops the call before the user sees a deletion request.
  it.each([
    { outcome: "refused", reason: "refused" },
    { outcome: "not_allowed", reason: "not allowed from this thread" },
    { outcome: "off", reason: "turned off in Settings" },
    { outcome: "failed", reason: "failed" },
  ])("shows a deletion attempt and its reason for $outcome", ({ outcome, reason }) => {
    const result = parseScheduleCallResult(JSON.stringify({ outcome }));

    const line = describeScheduleCall({
      tool: "schedule_delete",
      result,
      task: null,
      waiting: false,
      failed: false,
      followed: true,
      nowMs: NOW.getTime(),
    });

    expect(line).toEqual({
      heading: "Tried to delete a scheduled task",
      outcome: reason,
      open: null,
    });
  });

  // The card can also disappear after a refusal, expiry or dismissal.
  it.each([
    { waiting: true, outcome: "waiting for you" },
    { waiting: false, outcome: null },
  ])("records only a deletion proposal when waiting is $waiting", ({ waiting, outcome }) => {
    const result = parseScheduleCallResult(asked);

    const line = describeScheduleCall({
      tool: "schedule_delete",
      result,
      task: null,
      waiting,
      failed: false,
      followed: true,
      nowMs: NOW.getTime(),
    });

    expect(line).toEqual({ heading: "Asked to delete “Morning review”", outcome, open: null });
  });
});

describe("the task form", () => {
  it("saves the cadence the chosen kind makes, and a continued thread as the target", () => {
    const draft = formDraft({
      ...form(),
      name: " Weekly audit ",
      prompt: "Check dependencies.",
      cadenceKind: "weekly",
      weekday: 4,
      time: { hour: 17, minute: 30 },
      target: "thread",
      threadId: ThreadId.make("thread-7"),
    });
    expect(draft).toMatchObject({
      name: "Weekly audit",
      cadence: { kind: "weekly", weekday: 4, time: { hour: 17, minute: 30 } },
      target: { kind: "thread", threadId: "thread-7" },
    });
    expect(formProblems({ ...form(), name: "x", prompt: "y" }, NOW)).toEqual({});
  });

  it("keeps a one-time task's day and time, and refuses one already past", () => {
    const once = { kind: "once", date: "2026-10-22", time: { hour: 8, minute: 30 } } as const;
    const opened = taskForm(task({ cadence: once }), ENVIRONMENT);
    expect(formDraft(opened)?.cadence).toEqual(once);
    expect(
      formProblems({ ...opened, date: "2026-10-21", time: { hour: 7, minute: 0 } }, NOW).schedule,
    ).toMatch(/already passed/);
    // One that ran keeps its past time through a rename.
    const ran = task({
      status: "done",
      nextRunAt: null,
      cadence: { kind: "once", date: "2026-10-20", time: { hour: 8, minute: 30 } },
    });
    expect(formProblems({ ...taskForm(ran, ENVIRONMENT), name: "Renamed" }, NOW, ran)).toEqual({});
  });

  it("opens an existing task with its cadence's parts", () => {
    const opened = taskForm(
      task({ cadence: { kind: "hourly", minute: 15 }, target: { kind: "new_thread" } }),
      ENVIRONMENT,
    );
    expect(opened.cadenceKind).toBe("hourly");
    expect(opened.minute).toBe(15);
    expect(formDraft(opened)?.cadence).toEqual({ kind: "hourly", minute: 15 });
    // A room agent's continued thread stays that agent's through an edit.
    const forAgent = {
      kind: "thread",
      threadId: ThreadId.make("thread-7"),
      participantId: ThreadParticipantId.make("room-claude"),
    } as const;
    expect(formDraft(taskForm(task({ target: forAgent }), ENVIRONMENT))?.target).toEqual(forAgent);
  });
  it("starts a cron rule from the schedule picked so far, and keeps one the user wrote", () => {
    const weekly = { ...form(), cadenceKind: "weekly" as const, weekday: 5 };
    expect(customCadencePatch(weekly)).toEqual({ cadenceKind: "custom", cron: "0 9 * * 5" });
    // A one-time date would repeat every year as a rule: the rule is left as it was.
    expect(customCadencePatch({ ...form(), cadenceKind: "once" }).cron).toBe(form().cron);
    expect(customCadencePatch({ ...weekly, cron: "*/15 * * * *", cronChosen: true }).cron).toBe(
      "*/15 * * * *",
    );
    // A saved cron task opens with its rule as the user's own.
    expect(
      taskForm(task({ cadence: { kind: "custom", cron: "5 4 * * *" } }), ENVIRONMENT).cronChosen,
    ).toBe(true);
  });
});

describe("event tasks", () => {
  const CONTEXT = { repository: "acme/app", login: "badcuban", canConnect: true };
  const eventForm = (patch: Partial<ReturnType<typeof form>["webhook"]> = {}) => ({
    ...form(),
    name: "Triage",
    prompt: "Read the issue.",
    cadenceKind: "webhook" as const,
    webhook: webhookFormWithContext({ ...DEFAULT_WEBHOOK_FORM, ...patch }, CONTEXT),
  });

  it("starts from the project's repository and the signed-in user until they're set", () => {
    const filled = webhookFormWithContext(DEFAULT_WEBHOOK_FORM, CONTEXT);
    expect(filled).toMatchObject({
      source: "github",
      repository: "acme/app",
      logins: ["badcuban"],
    });
    // A project with no GitHub repository listens to any service instead.
    expect(
      webhookFormWithContext(DEFAULT_WEBHOOK_FORM, { ...CONTEXT, repository: null }).source,
    ).toBe("any");
    // What the user set stays.
    const chosen = { ...DEFAULT_WEBHOOK_FORM, repository: "me/fork", repositoryChosen: true };
    expect(webhookFormWithContext(chosen, CONTEXT).repository).toBe("me/fork");
  });

  it("saves the GitHub trigger the form makes, and opens it again the same", () => {
    const draft = formDraft({
      ...eventForm({ label: " agent ", onePerSubject: true }),
      target: "thread",
      threadId: ThreadId.make("thread-7"),
    });
    // A thread every event goes to has no per-issue threads.
    expect(draft?.cadence).toEqual({
      kind: "webhook",
      source: "github",
      github: {
        repository: "acme/app",
        when: "issue_labeled",
        label: "agent",
        from: { kind: "people", logins: ["badcuban"] },
        ignoreBots: true,
        onePerSubject: false,
      },
      filters: [],
      includeEvent: true,
      maxLateMinutes: 1440,
      dailyRunLimit: 20,
    });
    const saved = task({ cadence: draft!.cadence });
    expect(formDraft(taskForm(saved, ENVIRONMENT))?.cadence).toEqual(draft!.cadence);
  });

  it("names what keeps an event task from saving", () => {
    expect(formProblems(eventForm({ label: "agent" }), NOW)).toEqual({});
    expect(formProblems(eventForm(), NOW).schedule).toBe("Name the label to wait for.");
    expect(
      formProblems(eventForm({ label: "agent", logins: [], loginsChosen: true }), NOW).schedule,
    ).toBe("Add at least one GitHub username, or choose Anyone.");
    expect(
      formProblems(
        eventForm({
          label: "agent",
          filters: [{ path: "issue..title", op: "equals", value: "x" }],
        }),
        NOW,
      ).schedule,
    ).toMatch(/^Filter 1/);
    expect(
      formProblems({ ...eventForm({ label: "agent" }), prompt: "Look at {{headers.cookie}}" }, NOW)
        .schedule,
    ).toMatch(/cookie/);
  });

  it("warns before full access reaches anyone who can send an event", () => {
    const full = (patch: Parameters<typeof eventForm>[0]) => ({
      ...eventForm({ label: "agent", ...patch }),
      runtimeMode: "full-access" as const,
    });
    expect(eventTaskAccessWarning(full({ anyone: true }))).toBe(
      "Anyone who can comment on acme/app can start a run with full access.",
    );
    expect(eventTaskAccessWarning(full({ sourceChosen: true, source: "any" }))).toBe(
      "Anyone who has this task's address can start a run with full access.",
    );
    expect(eventTaskAccessWarning(full({}))).toBeNull();
    expect(
      eventTaskAccessWarning({ ...eventForm({ anyone: true }), runtimeMode: "approval-required" }),
    ).toBeNull();
  });
});

describe("check-backs on the Scheduled page", () => {
  const checkBack = (id: string, scheduledFor: string, participantId: string | null = null) => ({
    id,
    participantId: participantId === null ? null : ThreadParticipantId.make(participantId),
    scheduledFor,
    exact: false,
    recurring: false,
    durable: false,
  });

  it("lists each thread an agent will come back to once, soonest first", () => {
    const listed = checkBackThreads([
      { title: "Quiet", archivedAt: null },
      {
        title: "Deploy",
        archivedAt: null,
        checkBacks: [
          checkBack("late", "2026-10-21T15:00:00.000Z"),
          checkBack("soon", "2026-10-21T10:00:00.000Z", "participant-reviewer"),
        ],
      },
      {
        title: "Docs",
        archivedAt: null,
        checkBacks: [checkBack("docs", "2026-10-21T09:00:00.000Z")],
      },
      {
        title: "Gone",
        archivedAt: "2026-10-21T07:00:00.000Z",
        checkBacks: [checkBack("gone", "2026-10-21T08:30:00.000Z")],
      },
      {
        // Its runtime ended: the dormant one is neither the next nor one more.
        title: "Paused",
        archivedAt: null,
        checkBacks: [
          { ...checkBack("dormant", "2026-10-21T11:00:00.000Z"), dormant: true as const },
          checkBack("live", "2026-10-21T12:00:00.000Z"),
        ],
      },
    ]);
    expect(
      listed.map((entry) => [entry.thread.title, entry.soonest.id, entry.more] as const),
    ).toEqual([
      ["Docs", "docs", 0],
      ["Deploy", "soon", 1],
      ["Paused", "live", 0],
    ]);
  });
});

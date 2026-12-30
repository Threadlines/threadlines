import "../../index.css";

import {
  CiServiceError,
  type CiInsightJobsInput,
  type CiInsightLine,
  type CiInsightNumbers,
  type CiInsightsInput,
  type CiRefsInput,
  type CiRun,
  type CiRunInput,
  type CiRunsInput,
  type CiWorkflow,
} from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useCiAlertsStore } from "../../lib/ciAlertsStore";
import {
  ACCESS,
  ago,
  makeCiApi,
  makeJob,
  makeRun,
  makeSteps,
  PROJECT_ID,
  renderCiView,
  resetCiPage,
} from "./CiView.browser-harness";

const SELECTION = { host: "github.com", repository: "acme/app", runId: "1" };

const RELEASE: CiWorkflow = {
  id: "77",
  name: "Desktop Release",
  path: ".github/workflows/release.yml",
  inputs: [
    {
      name: "channel",
      description: "Channel",
      type: "choice",
      required: true,
      defaultValue: "nightly",
      options: ["nightly", "stable"],
    },
    {
      name: "force",
      description: "Start even when main has nothing new.",
      type: "boolean",
      required: false,
      defaultValue: "false",
      options: [],
    },
    {
      name: "version",
      description: null,
      type: "string",
      required: false,
      defaultValue: "",
      options: [],
    },
  ],
};

let rendered: Awaited<ReturnType<typeof renderCiView>> | null = null;

describe("CiView", () => {
  beforeEach(() => {
    resetCiPage();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rendered?.cleanup();
    rendered = null;
    resetCiPage();
  });

  it("shows a live run's step and the log of one that failed, as plain text", async () => {
    const failed = makeJob({
      id: "101",
      name: "Checks",
      status: "failure",
      steps: makeSteps([
        ["Set up job", 1],
        ["Typecheck", 20, "failure"],
        ["Build", 0, "skipped"],
      ]),
    });
    const live = makeJob({
      id: "102",
      name: "Unit tests",
      status: "running",
      steps: makeSteps([
        ["Set up job", 1],
        ["Run the tests", 30, "running"],
        ["Upload", 0, "queued"],
      ]),
    });
    const lines = Array.from({ length: 40 }, (_, index) => ({ text: `line ${index + 1}` }));
    const ci = makeCiApi({
      run: vi.fn(async () => ({
        access: ACCESS,
        run: makeRun({ status: "running" }),
        jobs: [failed, live],
        readAt: ago(0),
      })),
      jobLog: vi.fn(async () => ({
        lines: [...lines, { text: "<b>error</b> TS2304", level: "error" as const }],
        omitted: 12,
      })),
    });
    rendered = await renderCiView(ci, { selection: SELECTION });

    await expect.element(page.getByText("Run the tests")).toBeVisible();
    await expect.element(page.getByText("1 of 2 jobs done")).toBeVisible();
    const log = page.getByTestId("ci-log");
    await expect.element(log.getByText("<b>error</b> TS2304")).toBeVisible();
    expect(ci.jobLog).toHaveBeenCalledTimes(1);
    expect(ci.jobLog).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      host: "github.com",
      repository: "acme/app",
      runId: "1",
      jobId: "101",
      stepNumber: 2,
      lines: 200,
    });
    // The end first; the rest, and then GitHub for what was left out, on request.
    expect(log.getByText("line 20", { exact: true }).query()).toBeNull();
    expect(page.getByText("Open log on GitHub").query()).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Show more" }));
    await expect.element(log.getByText("line 20", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("Open log on GitHub")).toBeInTheDocument();
  });

  it("shows a pull request's runs as one row, and moves between them once open", async () => {
    const run = (overrides: Partial<CiRun>) =>
      makeRun({ kind: "pull-request", event: "pull_request", pullRequestNumber: 7, ...overrides });
    const runs = [
      run({ id: "1", status: "running", progress: { done: 1, total: 3, step: null } }),
      run({ id: "2", workflowId: "11", workflowName: "CodeQL" }),
    ];
    const ci = makeCiApi({
      runs: vi.fn(async () => ({ access: ACCESS, runs, hasMore: false, readAt: ago(0) })),
      run: vi.fn(async ({ runId }: CiRunInput) => ({
        access: ACCESS,
        run: runs.find(({ id }) => id === runId)!,
        jobs: [makeJob({ name: runId === "1" ? "Unit tests" : "Analyze" })],
        readAt: ago(0),
      })),
    });
    rendered = await renderCiView(ci);
    await expect.element(page.getByText("1 of 3 jobs done")).toBeVisible();
    expect(page.getByTestId("ci-run-row").all()).toHaveLength(1);

    // The row opens the run that is still going; the other one is a press away.
    await userEvent.click(page.getByTestId("ci-run-row"));
    await expect.element(page.getByText("Unit tests")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "CodeQL, passed" }));
    await expect.element(page.getByText("Analyze")).toBeVisible();
  });

  it("clears the dot of a failure too far back to be listed, once a list is newer than it", async () => {
    const ci = makeCiApi({
      runs: vi.fn(async () => ({
        access: ACCESS,
        runs: [makeRun({ id: "901" })],
        hasMore: true,
        readAt: ago(60),
      })),
    });
    const failAt = (failedAt: string) =>
      useCiAlertsStore.setState({
        failures: [
          {
            id: "github.com/acme/app/900/1",
            projectId: PROJECT_ID,
            host: "github.com",
            repository: "acme/app",
            runId: "900",
            workflowName: "Weekly audit",
            title: "Weekly audit",
            kind: "main",
            branch: "main",
            job: null,
            url: "https://github.com/acme/app/actions/runs/900",
            failedAt,
            announce: true,
            seen: false,
          },
        ],
      });
    const unseen = () => useCiAlertsStore.getState().failures.filter(({ seen }) => !seen);
    // Newer than the list, which may only not have it yet.
    failAt(ago(30));
    rendered = await renderCiView(ci);
    await expect.element(page.getByTestId("ci-run-row")).toBeVisible();
    expect(unseen()).toHaveLength(1);

    failAt(ago(3_600));
    await expect.poll(unseen).toHaveLength(0);
  });

  it("starts a workflow once with exactly what was chosen, and opens its run", async () => {
    const started = makeRun({ id: "555", title: "Desktop Release nightly" });
    const ci = makeCiApi({
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
      dispatch: vi.fn(async () => ({ runId: "555" })),
      run: vi.fn(async () => ({
        access: ACCESS,
        run: started,
        jobs: [makeJob()],
        readAt: ago(0),
      })),
    });
    rendered = await renderCiView(ci);

    await userEvent.click(page.getByRole("button", { name: "Run a workflow" }));
    await userEvent.click(page.getByRole("checkbox", { name: "Force" }));
    await userEvent.click(page.getByRole("combobox", { name: "Branch or tag" }));
    await userEvent.click(page.getByRole("option", { name: "release/2.0" }));
    await userEvent.dblClick(page.getByRole("button", { name: "Run on release/2.0" }));

    await expect
      .element(page.getByRole("heading", { name: "Desktop Release nightly" }))
      .toBeVisible();
    expect(ci.dispatch).toHaveBeenCalledTimes(1);
    expect(ci.dispatch).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      host: "github.com",
      repository: "acme/app",
      workflowId: "77",
      ref: "release/2.0",
      inputs: { channel: "nightly", force: "true" },
    });
  });

  it("finds a branch or tag the first list leaves out", async () => {
    const ci = makeCiApi({
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
      refs: vi.fn(async ({ query }: CiRefsInput) =>
        query === undefined
          ? { branches: ["feat/newest"], tags: ["v3.0.0"], hasMore: true }
          : { branches: ["fix/old-login"], tags: ["v1.0.0-login"], hasMore: true },
      ),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("button", { name: "Run a workflow" }));
    await userEvent.click(page.getByRole("combobox", { name: "Branch or tag" }));
    // The default branch leads, also when the list came without it.
    await expect.element(page.getByRole("option").nth(0)).toMatchTextContent("main");
    await expect.element(page.getByRole("option", { name: "v3.0.0" })).toBeVisible();

    await userEvent.click(page.getByPlaceholder("Search branches and tags"));
    // The clock stands still while the word goes in: on a busy machine the gap between two
    // letters can outlast the pause that starts a search. `keyboard` leaves a fake clock
    // alone, while `type` keeps it moving.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await userEvent.keyboard("login");
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await expect.element(page.getByRole("option", { name: "fix/old-login" })).toBeVisible();
    await expect.element(page.getByText("More names match. Keep typing.")).toBeVisible();
    // One request for the word, not one for each letter.
    expect(vi.mocked(ci.refs).mock.calls.map(([input]) => input.query)).toEqual([
      undefined,
      "login",
    ]);
    await userEvent.click(page.getByRole("option", { name: "v1.0.0-login" }));
    await expect.element(page.getByRole("button", { name: "Run on v1.0.0-login" })).toBeVisible();
  });

  it("takes a typed branch when the list can't be loaded", async () => {
    const ci = makeCiApi({
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
      refs: vi.fn(async () => {
        throw new Error("Unknown request tag: ci.refs");
      }),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("button", { name: "Run a workflow" }));
    await userEvent.click(page.getByRole("combobox", { name: "Branch or tag" }));
    await expect.element(page.getByRole("option", { name: "main" })).toBeVisible();
    await userEvent.type(page.getByPlaceholder("Search branches and tags"), "fix/a");
    await userEvent.click(page.getByRole("option", { name: 'Use "fix/a"' }));
    await userEvent.click(page.getByRole("button", { name: "Run on fix/a" }));
    await expect.element(page.getByText("Desktop Release started.")).toBeVisible();
    expect(ci.dispatch).toHaveBeenCalledWith(expect.objectContaining({ ref: "fix/a" }));
  });

  it("opens the run even when the form is edited while it starts", async () => {
    let answer = (_: { runId: string }) => {};
    const ci = makeCiApi({
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
      dispatch: vi.fn(() => new Promise<{ runId: string }>((resolve) => (answer = resolve))),
      run: vi.fn(async () => ({
        access: ACCESS,
        run: makeRun({ id: "555", title: "Desktop Release nightly" }),
        jobs: [makeJob()],
        readAt: ago(0),
      })),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("button", { name: "Run a workflow" }));
    await userEvent.click(page.getByRole("button", { name: "Run on main" }));
    await expect.element(page.getByRole("button", { name: "Starting…" })).toBeDisabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Version" }), "2.0.0");
    answer({ runId: "555" });
    await expect
      .element(page.getByRole("heading", { name: "Desktop Release nightly" }))
      .toBeVisible();
  });

  it("offers nothing that writes without write access", async () => {
    const access = { ...ACCESS, canWrite: false };
    const run = makeRun({ status: "failure" });
    const ci = makeCiApi({
      runs: vi.fn(async () => ({ access, runs: [run], hasMore: false, readAt: ago(0) })),
      run: vi.fn(async () => ({
        access,
        run,
        jobs: [makeJob({ status: "failure" })],
        readAt: ago(0),
      })),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByTestId("ci-run-row"));
    await expect.element(page.getByRole("button", { name: "Fix with an agent" })).toBeVisible();
    for (const name of [/^Re-run/u, /^Cancel/u, "Run a workflow"]) {
      expect(page.getByRole("button", { name }).query()).toBeNull();
    }
  });

  it("shows the other repositories when one cannot be read", async () => {
    const repository = (name: string) => ({
      projectId: PROJECT_ID,
      projectTitle: name,
      provider: "github" as const,
      host: "github.com",
      repository: `acme/${name}`,
    });
    rendered = await renderCiView(
      makeCiApi({
        repositories: vi.fn(async () => ({
          repositories: [repository("app"), repository("docs")],
        })),
        runs: vi.fn(async (input: CiRunsInput) => {
          if (input.repository === "acme/docs") {
            throw new CiServiceError({
              operation: "runs",
              detail: "GitHub Actions is turned off here.",
              reason: "forbidden",
            });
          }
          return { access: ACCESS, runs: [makeRun()], hasMore: false, readAt: ago(0) };
        }),
      }),
    );
    await expect.element(page.getByTestId("ci-run-row")).toBeVisible();
    await expect
      .element(page.getByTestId("ci-notice"))
      .toMatchTextContent("Couldn't load docs: GitHub Actions is turned off here.");
  });

  describe("with a second project that is slow to answer", () => {
    const answerFor = (repository: string) => ({
      access: ACCESS,
      runs: [makeRun({ title: `A run in ${repository}` })],
      hasMore: false,
      readAt: ago(0),
    });
    let answerSlow = () => {};
    const renderSlow = async () => {
      const slow = new Promise<void>((resolve) => (answerSlow = resolve));
      const ci = makeCiApi({
        repositories: vi.fn(async () => ({
          repositories: ["app", "docs"].map((name) => ({
            projectId: PROJECT_ID,
            projectTitle: name,
            provider: "github" as const,
            host: "github.com",
            repository: `acme/${name}`,
          })),
        })),
        runs: vi.fn(async ({ repository }: CiRunsInput) => {
          if (repository === "acme/docs") await slow;
          return answerFor(repository);
        }),
      });
      rendered = await renderCiView(ci);
      await expect.element(page.getByRole("combobox", { name: "Project" })).toBeVisible();
      await vi.waitFor(() => expect(ci.runs).toHaveBeenCalledTimes(4));
    };

    it("puts both on the page at once, so no row moves", async () => {
      await renderSlow();
      expect(page.getByTestId("ci-run-row").all()).toHaveLength(0);
      const counts = new Set<number>();
      const observer = new MutationObserver(() =>
        counts.add(document.querySelectorAll('[data-testid="ci-run-row"]').length),
      );
      observer.observe(document.body, { childList: true, subtree: true });
      answerSlow();
      await expect.element(page.getByText("A run in acme/docs").first()).toBeVisible();
      observer.disconnect();
      expect([...counts].filter((count) => count > 0)).toEqual([2]);
    });

    it("stops waiting for it after five seconds", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      await renderSlow();
      expect(page.getByTestId("ci-run-row").all()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect.element(page.getByText("A run in acme/app").first()).toBeVisible();
      answerSlow();
      await expect.element(page.getByText("A run in acme/docs").first()).toBeVisible();
    });
  });

  it("keeps the rows of a first visit while the workflows' past comes in", async () => {
    const steps = ["all", "main", "history"].map(() => {
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      return { answer, answered };
    });
    const ci = makeCiApi({
      runs: vi.fn(async ({ filter, workflowId }: CiRunsInput) => {
        await steps[workflowId ? 2 : filter === "main" ? 1 : 0]!.answered;
        return { access: ACCESS, runs: [makeRun()], hasMore: false, readAt: ago(0) };
      }),
    });
    const counts: number[] = [];
    const observer = new MutationObserver(() =>
      counts.push(document.querySelectorAll('[data-testid="ci-run-row"]').length),
    );
    observer.observe(document.body, { childList: true, subtree: true });
    rendered = await renderCiView(ci);
    for (const [index, step] of steps.entries()) {
      await vi.waitFor(() => expect(ci.runs).toHaveBeenCalledTimes(index === 2 ? 3 : 2));
      step.answer();
      // Each answer is drawn before the next one comes.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await expect.element(page.getByTestId("ci-run-row")).toBeVisible();
    observer.disconnect();
    expect(counts.slice(counts.findIndex((count) => count > 0))).not.toContain(0);
  });

  it("shows how long workflows take from what is kept, then opens the latest run that failed", async () => {
    const MINUTE = 60_000;
    const numbers: CiInsightNumbers = {
      runs: 40,
      passed: 38,
      passedOnRerun: 2,
      failed: 2,
      typicalMs: 6 * MINUTE + 26_000,
      slowMs: 10 * MINUTE,
    };
    const line = (overrides: Partial<CiInsightLine>): CiInsightLine => ({
      id: "10/pull-request",
      name: "CI",
      kind: "pull-request",
      week: { ...numbers, runs: 9, typicalMs: 5 * MINUTE },
      month: numbers,
      previousWeek: null,
      previousMonth: { ...numbers, typicalMs: 7 * MINUTE + 26_000 },
      days: [],
      ...overrides,
    });
    const answer = {
      lines: [
        line({}),
        line({ id: "11/main", name: "Release", kind: "main", month: { ...numbers, typicalMs: 1 } }),
      ],
      since: ago(61 * 86_400),
      reading: "done" as const,
      countsReruns: true,
      hasJobs: true,
      readAt: ago(0),
    };
    let answerFresh = () => {};
    const fresh = new Promise<void>((resolve) => (answerFresh = resolve));
    const ci = makeCiApi({
      insights: vi.fn(async ({ storedOnly }: CiInsightsInput) => {
        if (storedOnly) return answer;
        await fresh;
        return {
          ...answer,
          lines: [line({ month: { ...numbers, runs: 41 } }), answer.lines[1]!],
        };
      }),
      insightJobs: vi.fn(async ({ line: id }: CiInsightJobsInput) => ({
        passedRuns: 8,
        waitMs: 7_000,
        jobs: [
          { name: id === "11/main" ? "Publish" : "Browser Test", parts: 3, typicalMs: 163_000 },
        ],
        failedRuns: 4,
        countsReruns: true,
        neverStarted: 0,
        failing: [{ job: "Unit Test", step: "Test", runs: 3, runId: "77" }],
      })),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("tab", { name: "Insights" }));

    // The kept numbers, while the new runs are still being read.
    const lines = page.getByTestId("ci-insight-line");
    await expect.element(lines.first()).toMatchTextContent(/40 runs.*6m 26s.*90%/u);
    const detail = page.getByTestId("ci-insight-detail");
    await expect.element(detail).toMatchTextContent("1m faster than the 30 days before");
    answerFresh();
    await expect.element(lines.first()).toMatchTextContent("41 runs");

    await userEvent.click(page.getByText("7 days", { exact: true }));
    await expect.element(lines.first()).toMatchTextContent(/9 runs.*5m/u);

    await userEvent.click(lines.nth(1));
    await expect.element(detail.getByText("Publish")).toBeVisible();
    await userEvent.click(page.getByTestId("ci-insight-failing"));
    await vi.waitFor(() =>
      expect(ci.run).toHaveBeenCalledWith(expect.objectContaining({ runId: "77" })),
    );
  });

  it("shows no kept numbers to an account that may not read the repository", async () => {
    const numbers = { runs: 40, passed: 38, passedOnRerun: 2, failed: 2, typicalMs: 1, slowMs: 1 };
    let refuse = () => {};
    const refused = new Promise<void>((resolve) => (refuse = resolve));
    const ci = makeCiApi({
      insights: vi.fn(async ({ storedOnly }: CiInsightsInput) => {
        if (!storedOnly) {
          await refused;
          throw new CiServiceError({
            operation: "insights",
            detail: "You can't see this repository.",
            reason: "forbidden",
          });
        }
        return {
          lines: [
            {
              id: "10/main",
              name: "CI",
              kind: "main" as const,
              week: numbers,
              month: numbers,
              previousWeek: null,
              previousMonth: null,
              days: [],
            },
          ],
          since: ago(61 * 86_400),
          reading: "done" as const,
          countsReruns: true,
          hasJobs: false,
          readAt: ago(0),
        };
      }),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("tab", { name: "Insights" }));
    await expect.element(page.getByTestId("ci-insight-line")).toBeVisible();
    refuse();
    await expect.element(page.getByText("You can't see this repository.")).toBeVisible();
    expect(page.getByTestId("ci-insight-line").all()).toHaveLength(0);
  });

  it("drafts a failed run for an agent and sends nothing", async () => {
    const run = makeRun({ status: "failure" });
    const ci = makeCiApi({
      run: vi.fn(async () => ({
        access: ACCESS,
        run,
        jobs: [makeJob({ status: "failure", steps: makeSteps([["Typecheck", 20, "failure"]]) })],
        readAt: ago(0),
      })),
      jobLog: vi.fn(async () => ({ lines: [{ text: "error TS2304" }], omitted: 0 })),
    });
    rendered = await renderCiView(ci, { selection: SELECTION });
    await userEvent.click(page.getByRole("button", { name: "Fix with an agent" }));
    await vi.waitFor(() => {
      const prompts = Object.values(useComposerDraftStore.getState().draftsByThreadKey).map(
        (draft) => draft.prompt,
      );
      expect(prompts.some((prompt) => prompt.includes("> error TS2304"))).toBe(true);
    });
  });
});

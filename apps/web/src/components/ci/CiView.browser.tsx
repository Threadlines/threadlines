import "../../index.css";

import {
  CiServiceError,
  type CiRefsInput,
  type CiRun,
  type CiRunInput,
  type CiRunsInput,
  type CiWorkflow,
} from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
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

  it("opens an older run from its bar with the keyboard", async () => {
    const runs = [
      makeRun({ id: "2", commitSha: "b".repeat(40), createdAt: ago(900) }),
      makeRun({ id: "1", status: "failure", createdAt: ago(9_000) }),
    ];
    const ci = makeCiApi({
      runs: vi.fn(async () => ({ access: ACCESS, runs, hasMore: false, readAt: ago(0) })),
    });
    rendered = await renderCiView(ci);
    const bars = page.getByRole("group", { name: "Latest runs of CI on main" });
    const newest = bars.getByRole("button", { name: /^Passed/u });
    await expect.element(newest).toBeInTheDocument();
    newest.element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(bars.getByRole("button", { name: /^Failed/u })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(ci.run).toHaveBeenCalledWith(expect.objectContaining({ runId: "1" })),
    );
  });

  it("starts a workflow from its line with that line's own choices", async () => {
    const release = (id: string, title: string) =>
      makeRun({
        id,
        title,
        workflowId: RELEASE.id,
        workflowName: RELEASE.name,
        event: "workflow_dispatch",
      });
    const ci = makeCiApi({
      runs: vi.fn(async () => ({
        access: ACCESS,
        runs: [release("1", "Desktop Release nightly"), release("2", "Desktop Release stable")],
        hasMore: false,
        readAt: ago(0),
      })),
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("button", { name: "Run Desktop Release stable" }));
    await expect
      .element(page.getByRole("combobox", { name: "Channel" }))
      .toMatchTextContent("stable");
    // It only fills in the form: a stable release still takes both presses.
    expect(ci.dispatch).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Run on main" }));
    await expect
      .element(page.getByRole("button", { name: "Publish stable release" }))
      .toBeVisible();
    expect(ci.dispatch).not.toHaveBeenCalled();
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

  it("publishes a stable release only on a second, separate press", async () => {
    const ci = makeCiApi({
      workflows: vi.fn(async () => ({ access: ACCESS, workflows: [RELEASE] })),
    });
    rendered = await renderCiView(ci);
    await userEvent.click(page.getByRole("button", { name: "Run a workflow" }));
    await userEvent.click(page.getByRole("combobox", { name: "Channel" }));
    await userEvent.click(page.getByRole("option", { name: "stable" }));

    // A double tap only gets as far as the question.
    await userEvent.dblClick(page.getByRole("button", { name: "Run on main" }));
    const publish = page.getByRole("button", { name: "Publish stable release" });
    await expect.element(publish).toBeVisible();
    await expect
      .element(page.getByText("This publishes a stable release to everyone."))
      .toBeVisible();
    expect(ci.dispatch).not.toHaveBeenCalled();

    // Any change takes the question back.
    await userEvent.fill(page.getByRole("textbox", { name: "Version" }), "2.0.0");
    await expect.element(publish).not.toBeInTheDocument();
    const wait = () => new Promise((resolve) => setTimeout(resolve, 700));
    await wait();
    await userEvent.click(page.getByRole("button", { name: "Run on main" }));
    await wait();
    await userEvent.click(publish);
    await expect.element(page.getByText("Desktop Release started.")).toBeVisible();
    expect(ci.dispatch).toHaveBeenCalledTimes(1);
    expect(ci.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ref: "main",
        inputs: { channel: "stable", force: "false", version: "2.0.0" },
      }),
    );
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

  it("shows a job without steps by its whole log, with the buttons and the name of its host", async () => {
    const repository = { host: "gitlab.com", repository: "acme/mobile/app" };
    const run = makeRun({ status: "failure", endedAt: ago(500) });
    const ci = makeCiApi({
      repositories: vi.fn(async () => ({
        repositories: [
          {
            projectId: PROJECT_ID,
            projectTitle: "App",
            provider: "gitlab" as const,
            ...repository,
          },
        ],
      })),
      run: vi.fn(async () => ({
        access: { ...ACCESS, runActions: ["cancel" as const, "rerun-failed" as const] },
        run,
        jobs: [makeJob({ name: "test: unit", status: "failure", hasLog: true })],
        readAt: ago(0),
      })),
      jobLog: vi.fn(async () => ({ lines: [{ text: "Job failed: exit code 1" }], omitted: 9 })),
    });
    rendered = await renderCiView(ci, { selection: { ...repository, runId: "1" } });

    await expect.element(page.getByText("Job failed: exit code 1")).toBeVisible();
    expect(ci.jobLog).toHaveBeenCalledWith(expect.not.objectContaining({ stepNumber: 1 }));
    await expect.element(page.getByRole("button", { name: "Open log on GitLab" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "GitLab", exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Re-run failed job" })).toBeVisible();
    expect(page.getByRole("button", { name: "Re-run all jobs" }).query()).toBeNull();
  });

  it("keeps saying a run is being cancelled until GitHub shows it", async () => {
    let status: "running" | "cancelled" = "running";
    const ci = makeCiApi({
      run: vi.fn(async () => ({
        access: ACCESS,
        run: makeRun({ status }),
        jobs: [makeJob({ status })],
        readAt: ago(0),
      })),
    });
    rendered = await renderCiView(ci, { selection: SELECTION });
    await userEvent.click(page.getByRole("button", { name: "Cancel run" }));
    await vi.waitFor(() => expect(ci.run).toHaveBeenCalledTimes(2));
    await expect.element(page.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    status = "cancelled";
    await expect
      .element(page.getByRole("button", { name: "Re-run all jobs" }), { timeout: 10_000 })
      .toBeEnabled();
    expect(ci.runAction).toHaveBeenCalledTimes(1);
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

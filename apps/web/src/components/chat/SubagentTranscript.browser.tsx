import "../../index.css";

import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { setActiveFileViewerContext, useFileViewerStore } from "../../fileViewerStore";
import { SubagentTranscript } from "./SubagentTranscript";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const transcriptRpcMock = vi.hoisted(() => vi.fn());

vi.mock("./subagentTranscriptClient", () => ({
  readSubagentTranscriptPage: transcriptRpcMock,
}));

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_ID = ThreadId.make("thread-transcript");

/** Long enough to wrap at the panel's real width, which is the whole point of
 *  the case: the first line has to stop short of the timestamp on its own. */
const LONG_PROSE =
  "The router registers every panel destination before the sidebar mounts, which is why the agents tab renders empty on a cold load.";

const ENTRIES = [
  { id: "e1", role: "user", text: "Count the direct TypeScript files.", toolUses: [] },
  {
    id: "e2",
    role: "assistant",
    text: "Walked the route files.",
    toolUses: [],
    at: "2026-08-11T10:00:00.000Z",
  },
  {
    id: "e3",
    role: "assistant",
    text: "",
    toolUses: [{ name: "Read", summary: "Read: src/router.tsx" }],
    at: "2026-08-11T10:00:05.000Z",
  },
  { id: "e4", role: "user", text: "", toolUses: [], outputPreview: "export const routes = []" },
  {
    id: "e5",
    role: "assistant",
    text: LONG_PROSE,
    toolUses: [],
    at: "2026-08-11T10:00:20.000Z",
  },
];

/** The drill-in's real width: the panel is 330px and the transcript keeps the
 *  panel's 12px gutter inside it. */
function renderTranscript(options?: { cwd?: string; objective?: string }) {
  // The app renders every transcript under its query client; file chips in the
  // prose look themselves up through it.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <div style={{ boxSizing: "border-box", display: "flex", height: 520, width: 330 }}>
        <SubagentTranscript
          environmentId={ENVIRONMENT_ID}
          threadId={THREAD_ID}
          agentIds={["agent-1"]}
          cwd={options?.cwd}
          objective={options?.objective}
          scrollable
          className="min-w-0"
        />
      </div>
    </QueryClientProvider>,
  );
}

/** The text of the block above the thread, or null when there is none. */
function instructionBlockText(): string | null {
  return (
    document.querySelector("[data-subagent-transcript-instruction='true']")?.textContent ?? null
  );
}

/** The rect of an element's first rendered line -- not the element's box,
 *  whose top is the top of a possibly multi-line paragraph. */
function firstLineRect(element: Element): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(element);
  const [first] = [...range.getClientRects()];
  if (first === undefined) {
    throw new Error("element rendered no line boxes");
  }
  return first;
}

function lineRectCount(element: Element): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getClientRects().length;
}

function centerY(rect: DOMRect): number {
  return (rect.top + rect.bottom) / 2;
}

describe("SubagentTranscript drill-in", () => {
  beforeEach(async () => {
    await resetTestPage();
    transcriptRpcMock.mockReset();
    transcriptRpcMock.mockResolvedValue({
      entries: ENTRIES,
      truncated: false,
      offset: 0,
      totalEntries: ENTRIES.length,
    });
  });

  it("reads a one-call run as that call, and opens it into its output", async () => {
    renderTranscript();
    // The provider's "Read: <path>" fallback reads as a plain step.
    const line = page.getByRole("button", { name: "Read router.tsx" });
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector("[data-activity-detail='true']")).toBeNull();

    await line.click();

    await expect.element(line).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("export const routes = []")).toBeVisible();
  });

  it("shows a file reference in the agent's prose as a compact chip that opens the viewer", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [
        {
          id: "f1",
          role: "assistant",
          text:
            "The gutter is set in `apps/web/src/components/chat/AgentsPanel.tsx:300` and read " +
            "back in `apps/web/src/components/chat/SubagentTranscript.tsx:42`. Call " +
            "`spawn_agent` to add one.",
          toolUses: [],
          at: "2026-08-11T10:00:00.000Z",
        },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 1,
    });
    setActiveFileViewerContext({ environmentId: ENVIRONMENT_ID, cwd: "C:/repo", threadRef: null });

    try {
      renderTranscript({ cwd: "C:/repo" });
      // The chip reads as a file, not as the raw path it was written as.
      const reference = page.getByRole("link", { name: "AgentsPanel.tsx · L300" });
      await expect.element(reference).toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "SubagentTranscript.tsx · L42" }))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("chat/AgentsPanel.tsx:300");

      // A backticked token that is not a file is untouched.
      const inlineCode = [...document.querySelectorAll(".chat-markdown code")];
      expect(inlineCode.map((element) => element.textContent)).toEqual(["spawn_agent"]);

      // At the panel's width the chip stays one line inside the transcript
      // rather than breaking mid-path, and holds the 18px line box the
      // surrounding rows are set on.
      const scroller = document.querySelector<HTMLElement>("[data-subagent-transcript='true']")!;
      for (const chip of document.querySelectorAll<HTMLElement>("a.chat-markdown-file-link")) {
        const label = chip.querySelector<HTMLElement>(".chat-markdown-file-link-label")!;
        expect(lineRectCount(label)).toBe(1);
        expect(chip.scrollWidth).toBeLessThanOrEqual(chip.clientWidth + 1);
        expect(chip.getBoundingClientRect().height).toBeLessThanOrEqual(18);
        expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(
          scroller.getBoundingClientRect().right,
        );
      }

      await reference.click();
      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.isOpen).toBe(true);
        expect(state.activePath).toBe("apps/web/src/components/chat/AgentsPanel.tsx");
        expect(state.revealLine).toBe(300);
      });
    } finally {
      setActiveFileViewerContext(null);
      useFileViewerStore.getState().close();
    }
  });

  /** A transcript that opens on the agent's own work, with no user message to
   *  lift out of it -- the shape a forked Codex child arrives in. */
  function mockCodexShapedTranscript() {
    transcriptRpcMock.mockResolvedValue({
      entries: [
        {
          id: "c1",
          role: "assistant",
          text: "Walked the route files.",
          toolUses: [],
          at: "2026-08-11T10:00:00.000Z",
        },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 1,
    });
  }

  it("uses the transcript's own leading message as the instruction", async () => {
    // ENTRIES opens with a user message: the shape a Claude child arrives in,
    // whose first stored record is the spawn prompt.
    renderTranscript({ objective: "Spawned to count the files." });
    await expect.element(page.getByText("Count the direct TypeScript files.")).toBeVisible();

    expect(instructionBlockText()).toContain("Count the direct TypeScript files.");
    expect(instructionBlockText()).not.toContain("Spawned to count the files.");
  });

  it("stands in the agent's objective when the transcript has no leading message", async () => {
    mockCodexShapedTranscript();
    renderTranscript({ objective: "Spawned to count the files." });
    await expect.element(page.getByText("Walked the route files.")).toBeVisible();

    expect(instructionBlockText()).toContain("Spawned to count the files.");
  });

  it("shows no instruction block without a leading message or an objective", async () => {
    mockCodexShapedTranscript();
    renderTranscript();
    await expect.element(page.getByText("Walked the route files.")).toBeVisible();

    expect(instructionBlockText()).toBeNull();
  });

  it("reads the spawn prompt separately when the newest page starts past it", async () => {
    // A working agent's transcript runs to hundreds of records, so the page the
    // panel opens on is nowhere near the prompt.
    const [spawnPrompt, ...laterEntries] = ENTRIES;
    transcriptRpcMock.mockImplementation(
      async (input: { readonly offset?: number; readonly limit?: number }) =>
        input.offset === 0 && input.limit === 1
          ? { entries: [spawnPrompt], truncated: true, offset: 0, totalEntries: 300 }
          : { entries: laterEntries, truncated: true, offset: 296, totalEntries: 300 },
    );
    renderTranscript({ objective: "Spawned to count the files." });
    await expect
      .element(page.getByText("Count the direct TypeScript files."), { timeout: 5_000 })
      .toBeVisible();

    expect(instructionBlockText()).toContain("Count the direct TypeScript files.");
    expect(instructionBlockText()).not.toContain("Spawned to count the files.");
    // The prompt is the block above the thread and nothing else: it is not
    // also a step, and it sits above the paging control rather than under it.
    expect(document.querySelectorAll("[data-subagent-transcript-entry='user']")).toHaveLength(1);
    const instructionBlock = document.querySelector(
      "[data-subagent-transcript-instruction='true']",
    );
    const loadEarlier = page.getByRole("button", { name: "Load earlier" }).element();
    expect(
      instructionBlock!.compareDocumentPosition(loadEarlier) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("opens a long message at the end on its first lines, and Show less closes it", async () => {
    const entries = [
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `p${index}`,
        role: "assistant",
        text: LONG_PROSE,
        toolUses: [],
      })),
      { id: "long", role: "user", text: `${LONG_PROSE}\n\n`.repeat(30), toolUses: [] },
    ];
    transcriptRpcMock.mockResolvedValue({
      entries,
      truncated: false,
      offset: 0,
      totalEntries: entries.length,
    });
    renderTranscript();
    const label = page.getByRole("button", { name: "Instruction" });
    await expect.element(label).toBeVisible();
    const transcript = document.querySelector<HTMLElement>("[data-subagent-transcript]")!;
    const labelTop = () =>
      label.element().getBoundingClientRect().top - transcript.getBoundingClientRect().top;
    const showLess = page.getByRole("button", { name: "Show less" });
    // All of the prose is drawn, and the end is in view under it.
    await vi.waitFor(() => {
      expect(transcript.scrollHeight).toBeGreaterThan(1_200);
      expect(labelTop()).toBeLessThan(transcript.clientHeight);
    });

    await label.click();
    await vi.waitFor(() => expect(labelTop()).toBeLessThan(transcript.clientHeight / 4));
    expect(labelTop()).toBeGreaterThan(0);
    await expect.element(showLess).not.toBeInTheDocument();

    transcript.scrollTop += 800;
    await showLess.click();
    await expect.element(label).toHaveAttribute("aria-expanded", "false");
    expect(labelTop()).toBeGreaterThan(0);
    expect(labelTop()).toBeLessThan(transcript.clientHeight);
    await expect.element(showLess).not.toBeInTheDocument();
  });

  it("shows all of what opens low in a transcript that did not fill the view", async () => {
    const entries = [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `p${index}`,
        role: "assistant",
        text: LONG_PROSE,
        toolUses: [],
      })),
      { id: "low", role: "user", text: `${LONG_PROSE}\n\n`.repeat(3), toolUses: [] },
    ];
    transcriptRpcMock.mockResolvedValue({
      entries,
      truncated: false,
      offset: 0,
      totalEntries: entries.length,
    });
    renderTranscript();
    const label = page.getByRole("button", { name: "Instruction" });
    await expect.element(label).toBeVisible();
    const transcript = document.querySelector<HTMLElement>("[data-subagent-transcript]")!;
    const view = transcript.getBoundingClientRect();
    await vi.waitFor(() =>
      expect(label.element().getBoundingClientRect().top).toBeGreaterThan(view.top + 350),
    );
    expect(transcript.scrollHeight, "nothing to scroll yet").toBe(transcript.clientHeight);

    await label.click();
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-open-fold] [data-subagent-transcript-message="true"]')!
          .getBoundingClientRect().bottom,
      ).toBeLessThanOrEqual(view.bottom),
    );
  });

  it("wraps a long first line under the timestamp instead of into it", async () => {
    renderTranscript();
    await expect.element(page.getByText(LONG_PROSE)).toBeVisible();

    const entry = [...document.querySelectorAll("[data-subagent-transcript-entry='assistant']")].at(
      -1,
    )!;
    const prose = entry.querySelector(".chat-markdown p")!;
    const time = entry.querySelector("[data-subagent-transcript-time='true']")!;
    const timeRect = time.getBoundingClientRect();
    const line = firstLineRect(prose);

    // The case is only real if the prose wrapped.
    expect(lineRectCount(prose)).toBeGreaterThan(1);
    // The time shares the prose's first line, and the line stops short of it.
    expect(Math.abs(centerY(timeRect) - centerY(line))).toBeLessThanOrEqual(2);
    expect(line.right).toBeLessThanOrEqual(timeRect.left + 0.5);
  });
});

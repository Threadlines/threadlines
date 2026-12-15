import { ASSISTANT_STREAM_FLUSH_INTERVAL_MS } from "@threadlines/shared/threadLimits";
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import ChatMarkdown from "../components/ChatMarkdown";
import {
  StreamingRevealSyncContext,
  useStreamingRevealSync,
  useStreamingTextReveal,
} from "./useStreamingTextReveal";

const FULL_TEXT = "First paragraph of a streamed reply. Second sentence with more words to reveal.";

function Harness({
  onApi,
}: {
  onApi: (api: { push: (text: string, streaming: boolean) => void }) => void;
}) {
  const [text, setText] = useState("");
  const [streaming, setStreaming] = useState(true);
  const ref = useRef<HTMLDivElement>(null);
  const { revealing } = useStreamingTextReveal(ref, streaming);
  onApi({
    push: (next, live) => {
      setText(next);
      setStreaming(live);
    },
  });
  return (
    <div>
      <div ref={ref} data-testid="body">
        <p>{text}</p>
        <p>{text.length > 40 ? "Trailing block" : ""}</p>
      </div>
      <span data-testid="state">{revealing ? "revealing" : "settled"}</span>
      <span data-testid="committed">{text.length}</span>
    </div>
  );
}

describe("useStreamingTextReveal", () => {
  it("discards old reveal deadlines when a shorter final render precedes a deferred suffix", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      let api!: { push: (text: string, streaming: boolean) => void };
      const screen = await render(
        <Harness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const body = screen.getByTestId("body").element();
      const push = (length: number, live: boolean) => {
        flushSync(() => api.push("x".repeat(length), live));
      };
      push(30, true);
      vi.advanceTimersByTime(320);
      expect(body.textContent).toHaveLength(30);
      push(40, true);
      push(10, false);
      push(30, false);
      vi.advanceTimersByTime(16);
      expect(body.textContent).toHaveLength(12);
      vi.advanceTimersByTime(120);
      expect(body.textContent).toHaveLength(30);
    } finally {
      focus.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reveals each burst within 200 ms plus one frame, even when another arrives", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      let api!: { push: (text: string, streaming: boolean) => void };
      const screen = await render(
        <Harness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const paragraph = screen.getByTestId("body").element().querySelector("p")!;
      const push = (length: number, live = true) => {
        flushSync(() => api.push("x".repeat(length), live));
      };
      push(10);
      vi.advanceTimersByTime(1_000);
      push(110);
      vi.advanceTimersByTime(100);
      expect(paragraph.textContent.length).toBeGreaterThan(10);
      expect(paragraph.textContent.length).toBeLessThan(110);
      push(210);
      vi.advanceTimersByTime(116);
      expect(paragraph.textContent.length).toBeGreaterThanOrEqual(110);
      vi.advanceTimersByTime(100);
      expect(paragraph.textContent.length).toBe(210);

      vi.advanceTimersByTime(2_000);
      push(610);
      vi.advanceTimersByTime(160);
      push(611, false);
      vi.advanceTimersByTime(56);
      expect(paragraph.textContent.length).toBeGreaterThanOrEqual(610);
      vi.advanceTimersByTime(100);
      expect(paragraph.textContent.length).toBe(611);
    } finally {
      focus.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reveals streamed text gradually and lands on the full text once streaming ends", async () => {
    // The reveal advances on animation frames timed by performance.now(). The
    // test drives both, so a busy machine that delays frames or folds the two
    // flushes into one render cannot leave nothing revealed at the check.
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      let api: { push: (text: string, streaming: boolean) => void } | null = null;
      const screen = await render(
        <Harness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const body = screen.getByTestId("body").element();
      const committed = screen.getByTestId("committed");

      // Two flushes one interval apart: the second one must trail the real text.
      api!.push(FULL_TEXT.slice(0, 20), true);
      await expect.element(committed).toHaveTextContent("20");
      vi.advanceTimersByTime(ASSISTANT_STREAM_FLUSH_INTERVAL_MS);
      api!.push(FULL_TEXT.slice(0, 60), true);
      await expect.element(committed).toHaveTextContent("60");
      vi.advanceTimersByTime(16);
      const shown = body.textContent?.length ?? 0;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(60);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("revealing");

      api!.push(FULL_TEXT, false);
      await expect.element(committed).toHaveTextContent(String(FULL_TEXT.length));
      // The rest lands within the 120 ms drain.
      vi.advanceTimersByTime(200);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("settled");
      expect(body.textContent).toBe(`${FULL_TEXT}Trailing block`);
      expect(body.querySelectorAll<HTMLElement>("p")[1]?.style.display).toBe("");

      // Once settled, no animation frames continue firing while idle.
      const rafSpy = vi.spyOn(window, "requestAnimationFrame");
      vi.advanceTimersByTime(300);
      expect(rafSpy).not.toHaveBeenCalled();
      rafSpy.mockRestore();
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not schedule animation frames for settled messages or caught-up pauses", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    try {
      function SettledHarness() {
        const ref = useRef<HTMLDivElement>(null);
        const { revealing } = useStreamingTextReveal(ref, false);
        return (
          <div>
            <div ref={ref} data-testid="settled-body">
              <p>{FULL_TEXT}</p>
            </div>
            <span data-testid="settled-state">{revealing ? "revealing" : "settled"}</span>
          </div>
        );
      }

      const screen = await render(<SettledHarness />);
      await expect.element(screen.getByTestId("settled-state")).toMatchTextContent("settled");
      expect(screen.getByTestId("settled-body").element().textContent).toBe(FULL_TEXT);
      vi.advanceTimersByTime(300);
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not restore stale raw markdown when React shrinks a reused Text node to equal the masked prefix", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      let api: {
        setState: (next: {
          readonly prefix: string;
          readonly linkLabel: string | null;
          readonly streaming: boolean;
        }) => void;
      } | null = null;

      function LinkCloseHarness({
        onApi,
      }: {
        onApi: (next: {
          setState: (value: {
            readonly prefix: string;
            readonly linkLabel: string | null;
            readonly streaming: boolean;
          }) => void;
        }) => void;
      }) {
        const [state, setState] = useState<{
          readonly prefix: string;
          readonly linkLabel: string | null;
          readonly streaming: boolean;
        }>({ prefix: "Read ", linkLabel: null, streaming: true });
        const ref = useRef<HTMLDivElement>(null);
        const { revealing } = useStreamingTextReveal(ref, state.streaming);
        onApi({ setState });
        return (
          <div>
            <div ref={ref} data-testid="link-body">
              <p>
                {state.prefix}
                {state.linkLabel !== null ? (
                  <a href="https://example.com">{state.linkLabel}</a>
                ) : null}
              </p>
            </div>
            <span data-testid="link-state">{revealing ? "revealing" : "settled"}</span>
            <span data-testid="link-prefix-len">{state.prefix.length}</span>
          </div>
        );
      }

      const screen = await render(
        <LinkCloseHarness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const body = screen.getByTestId("link-body").element();
      const prefixLen = screen.getByTestId("link-prefix-len");

      // First sight is "Read " (shown = 5).
      await expect.element(prefixLen).toHaveTextContent("5");
      expect(body.textContent).toBe("Read ");

      // Second chunk grows the same Text node with an unclosed markdown link,
      // which RevealMask truncates to a shorter masked prefix.
      const rawPrefix = "Read [docs](https://example.com/long-streaming-path-still-arriving";
      api!.setState({ prefix: rawPrefix, linkLabel: null, streaming: true });
      await expect.element(prefixLen).toHaveTextContent(String(rawPrefix.length));
      const maskedPrefix = body.textContent ?? "";
      expect(maskedPrefix.length).toBeLessThan(rawPrefix.length);
      expect(rawPrefix.startsWith(maskedPrefix)).toBe(true);

      // Now React rewrites that exact reused Text node to equal the masked
      // prefix (`entry.written`) and appends <a>docs</a> as streaming ends.
      api!.setState({ prefix: maskedPrefix, linkLabel: "docs", streaming: false });
      await expect.element(prefixLen).toHaveTextContent(String(maskedPrefix.length));
      vi.advanceTimersByTime(300);

      await expect.element(screen.getByTestId("link-state")).toMatchTextContent("settled");
      expect(body.textContent).toBe(`${maskedPrefix}docs`);
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shows full text with zero animation frames and settles completed streams immediately while unattended", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    try {
      let api: { push: (text: string, streaming: boolean) => void } | null = null;
      const screen = await render(
        <Harness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const body = screen.getByTestId("body").element();
      const committed = screen.getByTestId("committed");

      api!.push(FULL_TEXT.slice(0, 20), true);
      await expect.element(committed).toHaveTextContent("20");
      api!.push(FULL_TEXT.slice(0, 60), true);
      await expect.element(committed).toHaveTextContent("60");

      // While unattended, full text appears immediately without scheduling rAF ticks.
      expect(body.textContent).toBe(`${FULL_TEXT.slice(0, 60)}Trailing block`);
      expect(body.querySelectorAll<HTMLElement>("p")[1]?.style.display).toBe("");
      await expect.element(screen.getByTestId("state")).toMatchTextContent("settled");
      expect(rafSpy).not.toHaveBeenCalled();

      // Completing the stream while unattended settles immediately without waiting for a deferred rAF.
      api!.push(FULL_TEXT, false);
      await expect.element(committed).toHaveTextContent(String(FULL_TEXT.length));
      await expect.element(screen.getByTestId("state")).toMatchTextContent("settled");
      expect(body.textContent).toBe(`${FULL_TEXT}Trailing block`);
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels active reveal and final drain immediately when the window loses focus", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    let focused = true;
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    try {
      let api: { push: (text: string, streaming: boolean) => void } | null = null;
      const screen = await render(
        <Harness
          onApi={(next) => {
            api = next;
          }}
        />,
      );
      const body = screen.getByTestId("body").element();
      const committed = screen.getByTestId("committed");

      // Start an active attended reveal so trailing text is masked.
      api!.push(FULL_TEXT.slice(0, 20), true);
      await expect.element(committed).toHaveTextContent("20");
      vi.advanceTimersByTime(ASSISTANT_STREAM_FLUSH_INTERVAL_MS);
      api!.push(FULL_TEXT.slice(0, 60), true);
      await expect.element(committed).toHaveTextContent("60");
      vi.advanceTimersByTime(16);
      expect((body.textContent ?? "").length).toBeLessThan(60);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("revealing");

      // Losing focus mid-stream restores full text immediately and stops scheduling rAFs.
      const rafSpy = vi.spyOn(window, "requestAnimationFrame");
      focused = false;
      window.dispatchEvent(new Event("blur"));
      expect(body.textContent).toBe(`${FULL_TEXT.slice(0, 60)}Trailing block`);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("settled");
      vi.advanceTimersByTime(200);
      expect(rafSpy).not.toHaveBeenCalled();

      // Regain focus while still streaming, enter the final drain, then blur mid-drain.
      focused = true;
      window.dispatchEvent(new Event("focus"));
      api!.push(FULL_TEXT.slice(0, 65), true);
      await expect.element(committed).toHaveTextContent("65");
      vi.advanceTimersByTime(16);
      api!.push(FULL_TEXT, false);
      await expect.element(committed).toHaveTextContent(String(FULL_TEXT.length));
      expect((body.textContent ?? "").length).toBeLessThan(`${FULL_TEXT}Trailing block`.length);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("revealing");

      rafSpy.mockClear();
      focused = false;
      window.dispatchEvent(new Event("blur"));
      expect(body.textContent).toBe(`${FULL_TEXT}Trailing block`);
      await expect.element(screen.getByTestId("state")).toMatchTextContent("settled");
      vi.advanceTimersByTime(200);
      expect(rafSpy).not.toHaveBeenCalled();
      rafSpy.mockRestore();
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("hides empty trailing code fences and list items until their first character arrives", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      function EmptyTrailingHarness(props: { step: number }) {
        const ref = useRef<HTMLDivElement>(null);
        useStreamingTextReveal(ref, true);
        return (
          <div>
            <div ref={ref} data-testid="empty-trailing-body">
              <p>
                {props.step === 0
                  ? "Intro."
                  : "Intro paragraph with plenty of trailing words still waiting to be revealed."}
              </p>
              {props.step >= 1 ? (
                <ul>
                  <li data-testid="trailing-li">{props.step >= 2 ? "First item" : ""}</li>
                </ul>
              ) : null}
              {props.step >= 1 ? (
                <div className="chat-markdown-codeblock-group" data-testid="trailing-code-group">
                  <div className="chat-markdown-codeblock">
                    <div className="chat-markdown-codeblock-actions" data-chat-find-ignore="">
                      <button type="button" aria-label="Copy" />
                    </div>
                    <pre data-testid="trailing-pre">
                      <code>{props.step >= 2 ? "const x = 1;" : ""}</code>
                    </pre>
                  </div>
                </div>
              ) : null}
            </div>
            <span data-testid="empty-trailing-step">{props.step}</span>
          </div>
        );
      }

      const screen = await render(<EmptyTrailingHarness step={0} />);
      const stepEl = screen.getByTestId("empty-trailing-step");
      await expect.element(stepEl).toHaveTextContent("0");

      // Step 1: an empty <li> and an opened code fence (no text node yet) arrive
      // while the reveal is still inside the paragraph above them.
      await screen.rerender(<EmptyTrailingHarness step={1} />);
      await expect.element(stepEl).toHaveTextContent("1");
      expect(screen.getByTestId("trailing-li").element().style.display).toBe("none");
      expect(screen.getByTestId("trailing-code-group").element().style.display).toBe("none");
      expect(screen.getByTestId("trailing-pre").element().style.display).toBe("none");

      // Step 2: the first characters land inside both; they remain hidden until
      // the reveal advances to them, with no flash-then-collapse.
      await screen.rerender(<EmptyTrailingHarness step={2} />);
      await expect.element(stepEl).toHaveTextContent("2");
      expect(screen.getByTestId("trailing-li").element().style.display).toBe("none");
      expect(screen.getByTestId("trailing-code-group").element().style.display).toBe("none");
      expect(screen.getByTestId("trailing-pre").element().style.display).toBe("none");

      // Advance the reveal so everything lands visible.
      for (let frame = 0; frame < 40; frame += 1) {
        vi.advanceTimersByTime(16);
      }
      expect(screen.getByTestId("trailing-li").element().style.display).toBe("");
      expect(screen.getByTestId("trailing-code-group").element().style.display).toBe("");
      expect(screen.getByTestId("trailing-pre").element().style.display).toBe("");
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps empty trailing markdown list items and code fences hidden even if the reveal catches up during a pause", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      function RealMarkdownHarness(props: { text: string; streaming: boolean }) {
        const ref = useRef<HTMLDivElement>(null);
        const { revealing, sync } = useStreamingTextReveal(ref, props.streaming);
        return (
          <StreamingRevealSyncContext.Provider value={props.streaming || revealing ? sync : null}>
            <div ref={ref} data-testid="real-md-body">
              <ChatMarkdown text={props.text} cwd={undefined} isStreaming={props.streaming} />
            </div>
          </StreamingRevealSyncContext.Provider>
        );
      }

      const screen = await render(<RealMarkdownHarness text={"- first"} streaming={true} />);
      const body = screen.getByTestId("real-md-body").element();
      await vi.waitFor(() => {
        expect(body.querySelectorAll("li").length).toBe(1);
      });

      // Stream a bare trailing `- ` list item; react-markdown inserts a trailing
      // newline text node inside <ul> after the empty <li>.
      await screen.rerender(<RealMarkdownHarness text={"- first\n- "} streaming={true} />);
      await vi.waitFor(() => {
        expect(body.querySelectorAll("li").length).toBe(2);
      });

      // Let the reveal catch up completely during a pause between chunks.
      for (let frame = 0; frame < 30; frame += 1) {
        vi.advanceTimersByTime(16);
      }
      const items = body.querySelectorAll<HTMLElement>("li");
      expect(items[0]?.style.display).toBe("");
      expect(items[1]?.style.display).toBe("none");

      // Once the second item receives text and reveals, it becomes visible.
      await screen.rerender(<RealMarkdownHarness text={"- first\n- second"} streaming={true} />);
      await vi.waitFor(() => {
        expect(body.textContent).toContain("first");
      });
      for (let frame = 0; frame < 30; frame += 1) {
        vi.advanceTimersByTime(16);
      }
      expect(body.querySelectorAll<HTMLElement>("li")[1]?.style.display).toBe("");
      expect(body.textContent).toContain("second");

      // Open a trailing code fence and let the reveal catch up during a pause.
      await screen.rerender(
        <RealMarkdownHarness text={"- first\n- second\n\n```ts\n"} streaming={true} />,
      );
      await vi.waitFor(() => {
        expect(body.querySelector(".chat-markdown-codeblock-group")).not.toBeNull();
      });
      for (let frame = 0; frame < 30; frame += 1) {
        vi.advanceTimersByTime(16);
      }
      expect(body.querySelector<HTMLElement>(".chat-markdown-codeblock-group")?.style.display).toBe(
        "none",
      );

      // First code characters reveal the block cleanly.
      await screen.rerender(
        <RealMarkdownHarness text={"- first\n- second\n\n```ts\nconst x = 1;"} streaming={true} />,
      );
      for (let frame = 0; frame < 60; frame += 1) {
        vi.advanceTimersByTime(16);
      }
      expect(body.querySelector<HTMLElement>(".chat-markdown-codeblock-group")?.style.display).toBe(
        "",
      );
      expect(body.textContent).toContain("const x = 1;");
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores code block action labels so settling a shell block never hides it or drops focus", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      function ActionLabelHarness(props: { streaming: boolean }) {
        const ref = useRef<HTMLDivElement>(null);
        useStreamingTextReveal(ref, props.streaming);
        return (
          <div ref={ref} data-testid="action-label-body">
            <div className="chat-markdown-codeblock-group" data-testid="code-group">
              <div className="chat-markdown-codeblock">
                <div className="chat-markdown-codeblock-actions" data-chat-find-ignore="">
                  {!props.streaming ? (
                    <button type="button" data-testid="run-btn">
                      Run in terminal
                    </button>
                  ) : null}
                  <button type="button" data-testid="copy-btn">
                    Copy
                  </button>
                </div>
                <pre>
                  <code>git status</code>
                </pre>
              </div>
            </div>
          </div>
        );
      }

      const screen = await render(<ActionLabelHarness streaming={true} />);
      const group = screen.getByTestId("code-group").element() as HTMLElement;
      const copyBtn = screen.getByTestId("copy-btn").element() as HTMLButtonElement;
      copyBtn.focus();
      expect(document.activeElement).toBe(copyBtn);

      // Streaming ends and inserts "Run in terminal" ahead of "git status".
      await screen.rerender(<ActionLabelHarness streaming={false} />);
      expect(group.style.display).toBe("");
      expect(document.activeElement).toBe(copyBtn);
      expect(screen.getByTestId("run-btn").element().textContent).toBe("Run in terminal");
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("coalesces reveal sync calls from many updated blocks in one commit into a single DOM scan", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      function SyncingBlock(props: { text: string }) {
        const syncReveal = useStreamingRevealSync();
        useLayoutEffect(() => {
          syncReveal?.();
        });
        return <p>{props.text}</p>;
      }

      function ManyBlocksHarness(props: { count: number }) {
        const ref = useRef<HTMLDivElement>(null);
        const { sync } = useStreamingTextReveal(ref, true);
        return (
          <StreamingRevealSyncContext.Provider value={sync}>
            <div ref={ref} data-testid="many-blocks-body">
              {Array.from({ length: props.count }, (_, index) => (
                <SyncingBlock key={index} text={`Paragraph ${index}`} />
              ))}
            </div>
          </StreamingRevealSyncContext.Provider>
        );
      }

      const screen = await render(<ManyBlocksHarness count={1} />);
      const body = screen.getByTestId("many-blocks-body").element();
      const walkerSpy = vi.spyOn(document, "createTreeWalker");
      try {
        // Mount 30 new blocks in a single commit. Only the first child sync
        // should walk the container; the remaining 29 layout effects skip.
        await screen.rerender(<ManyBlocksHarness count={31} />);
        const containerWalks = walkerSpy.mock.calls.filter(([root]) => root === body).length;
        expect(containerWalks).toBe(1);
      } finally {
        walkerSpy.mockRestore();
      }
    } finally {
      hasFocusSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

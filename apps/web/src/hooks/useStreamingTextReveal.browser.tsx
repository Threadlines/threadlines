import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import ChatMarkdown from "../components/ChatMarkdown";
import { StreamingRevealSyncContext, useStreamingTextReveal } from "./useStreamingTextReveal";

describe("useStreamingTextReveal", () => {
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
});

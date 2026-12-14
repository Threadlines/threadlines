import { ASSISTANT_STREAM_FLUSH_INTERVAL_MS } from "@threadlines/shared/threadLimits";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { useStreamingTextReveal } from "./useStreamingTextReveal";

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
});

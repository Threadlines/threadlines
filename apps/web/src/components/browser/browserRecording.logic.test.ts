import { describe, expect, it } from "vite-plus/test";

import {
  formatBrowserRecordingDuration,
  formatBrowserRecordingMarkdown,
  pickBrowserKeyframes,
} from "./browserRecording.logic";

describe("browserRecording.logic", () => {
  it("formats elapsed durations as m:ss", () => {
    expect(formatBrowserRecordingDuration(0)).toBe("0:00");
    expect(formatBrowserRecordingDuration(4_400)).toBe("0:04");
    expect(formatBrowserRecordingDuration(83_000)).toBe("1:23");
  });

  it("picks evenly spaced keyframes always including first and last", () => {
    expect([...pickBrowserKeyframes(10, 4)]).toEqual([0, 3, 6, 9]);
    expect([...pickBrowserKeyframes(3, 5)]).toEqual([0, 1, 2]);
    expect([...pickBrowserKeyframes(5, 1)]).toEqual([4]);
  });

  it("renders timestamped steps, redacted inputs, console errors, and network failures", () => {
    const md = formatBrowserRecordingMarkdown({
      result: {
        startedAt: "2026-12-06T14:00:00.000Z",
        durationMs: 5_200,
        initialUrl: "http://localhost:5173/login",
        events: [
          {
            atMs: 400,
            kind: "input",
            url: "http://localhost:5173/login",
            selector: "#email",
            role: "email",
            label: "Email",
            valueSummary: "<16 chars>",
          },
          {
            atMs: 1_100,
            kind: "input",
            url: "http://localhost:5173/login",
            selector: "#password",
            role: "password",
            label: "Password",
            valueSummary: "[redacted]",
          },
          {
            atMs: 1_900,
            kind: "click",
            url: "http://localhost:5173/login",
            selector: '[data-testid="submit"]',
            role: "button",
            text: "Sign in",
          },
          {
            atMs: 2_600,
            kind: "navigate",
            url: "http://localhost:5173/dashboard",
          },
        ],
        consoleErrors: [
          { level: "error", text: "TypeError: x is undefined", at: "2026-12-06T14:00:03.000Z" },
        ],
        networkFailures: [
          {
            url: "http://localhost:5173/api/profile",
            status: 500,
            errorText: null,
            at: "2026-12-06T14:00:03.100Z",
          },
        ],
        truncated: false,
      },
      durationMs: 5_200,
      videoName: "browser-flow-localhost-5173-140000.webm",
      keyframeNames: ["browser-frame-01-140000.jpg"],
      endedEarly: null,
      videoMissing: null,
    });

    expect(md).toContain("- Start URL: http://localhost:5173/login");
    expect(md).toContain("- Duration: 0:05");
    expect(md).toContain('1. [0.4s] Edit email "Email" (`#email`) -> <16 chars>');
    expect(md).toContain('2. [1.1s] Edit password "Password" (`#password`) -> [redacted]');
    expect(md).toContain('3. [1.9s] Click button "Sign in" (`[data-testid="submit"]`)');
    expect(md).toContain("4. [2.6s] Navigate to http://localhost:5173/dashboard");
    expect(md).toContain("[error] TypeError: x is undefined");
    expect(md).toContain("HTTP 500: http://localhost:5173/api/profile");
  });
});

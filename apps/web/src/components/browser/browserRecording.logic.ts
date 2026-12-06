import type {
  DesktopPreviewFlowEvent,
  DesktopPreviewFlowRecordingResult,
} from "@threadlines/contracts";

/** Formats elapsed recording duration as `m:ss`. */
export function formatBrowserRecordingDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Selects up to `maxCount` evenly distributed frame indices from `0..total-1`,
 * always keeping the first and last frames when `maxCount >= 2`.
 */
export function pickBrowserKeyframes(total: number, maxCount: number): Set<number> {
  const picked = new Set<number>();
  if (total <= 0 || maxCount <= 0) return picked;
  if (total <= maxCount) {
    for (let i = 0; i < total; i += 1) picked.add(i);
    return picked;
  }
  if (maxCount === 1) {
    picked.add(total - 1);
    return picked;
  }
  const step = (total - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i += 1) {
    picked.add(Math.round(i * step));
  }
  return picked;
}

function formatOffset(atMs: number): string {
  return `${(Math.max(0, atMs) / 1000).toFixed(1)}s`;
}

function describeFlowEvent(event: DesktopPreviewFlowEvent): string {
  if (event.kind === "navigate") {
    return `Navigate to ${event.url || "(blank)"}`;
  }
  const targetParts: string[] = [];
  if (event.role) targetParts.push(event.role);
  if (event.label) targetParts.push(`"${event.label}"`);
  else if (event.text) targetParts.push(`"${event.text}"`);
  if (event.selector) targetParts.push(`(\`${event.selector}\`)`);
  const target = targetParts.length > 0 ? targetParts.join(" ") : "element";

  if (event.kind === "click") {
    return `Click ${target}`;
  }
  if (event.kind === "submit") {
    return `Submit ${target}`;
  }
  const valueNote = event.valueSummary ? ` -> ${event.valueSummary}` : "";
  return `Edit ${target}${valueNote}`;
}

export interface FormatBrowserRecordingInput {
  readonly result: DesktopPreviewFlowRecordingResult;
  readonly durationMs: number;
  readonly videoName: string | null;
  readonly keyframeNames: ReadonlyArray<string>;
  readonly endedEarly: "time" | "size" | null;
  readonly videoMissing: string | null;
}

/** Formats a browser flow recording into a concise Markdown repro log for an agent. */
export function formatBrowserRecordingMarkdown(input: FormatBrowserRecordingInput): string {
  const { result, durationMs, videoName, keyframeNames, endedEarly, videoMissing } = input;
  const lines: string[] = [
    "# Browser flow recording",
    "",
    `- Start URL: ${result.initialUrl || "(blank)"}`,
    `- Duration: ${formatBrowserRecordingDuration(durationMs)}`,
    `- Captured steps: ${result.events.length}${result.truncated ? " (truncated at limit)" : ""}`,
  ];

  if (videoName !== null) {
    lines.push(`- Video attachment: \`${videoName}\``);
  } else if (videoMissing !== null) {
    lines.push(`- Video: unavailable (${videoMissing})`);
  }
  if (keyframeNames.length > 0) {
    lines.push(`- Keyframe screenshots: ${keyframeNames.map((n) => `\`${n}\``).join(", ")}`);
  }
  if (endedEarly === "time") {
    lines.push("- Note: recording stopped automatically at the 3 minute limit.");
  } else if (endedEarly === "size") {
    lines.push(
      "- Note: recording stopped early because the video reached the 10 MB attachment limit.",
    );
  }

  lines.push("", "## Steps");
  if (result.events.length === 0) {
    lines.push("_No DOM interactions or navigations were recorded._");
  } else {
    result.events.forEach((event, index) => {
      lines.push(`${index + 1}. [${formatOffset(event.atMs)}] ${describeFlowEvent(event)}`);
    });
  }

  if (result.consoleErrors.length > 0) {
    lines.push("", "## Console errors & warnings");
    for (const entry of result.consoleErrors) {
      lines.push(`- [${entry.level}] ${entry.text}`);
    }
  }

  if (result.networkFailures.length > 0) {
    lines.push("", "## Failed network requests");
    for (const failure of result.networkFailures) {
      const status =
        failure.status !== null ? `HTTP ${failure.status}` : (failure.errorText ?? "network error");
      lines.push(`- ${status}: ${failure.url}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

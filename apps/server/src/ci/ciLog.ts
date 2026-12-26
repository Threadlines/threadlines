/**
 * Finding one step in a job's log. GitHub serves the log of a whole job as text,
 * each line led by its time, with nothing that says which step wrote it. A
 * step's own times are whole seconds, so several short steps can share one; the
 * line GitHub prints as each step starts ("##[group]Run ...") tells those apart.
 * Gitea and Forgejo do the same with a line of their own ("⭐ Run Main ...").
 */
import type { CiJobLog, CiLogLine, CiStep } from "@threadlines/contracts";

const MAX_LINE_LENGTH = 2_000;
const LINE = /^\uFEFF?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z ?(.*)$/u;
const STEP_START = "##[group]Run ";
const GITEA_STEP_START = "⭐ Run Main ";
// Colors, cursor moves and terminal titles, then any control character left over.
// oxlint-disable-next-line no-control-regex
const ESCAPES = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[@-Z\\-_])/gu;
// oxlint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/gu;

interface LogEntry {
  /** Seconds since the epoch; a line without a time belongs with the one before it. */
  readonly second: number;
  readonly text: string;
}

const secondOf = (iso: string | null): number | null => {
  if (iso === null) return null;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : Math.floor(time / 1000);
};

function parseEntries(text: string): ReadonlyArray<LogEntry> {
  const entries: LogEntry[] = [];
  let second = Number.NEGATIVE_INFINITY;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const match = LINE.exec(line);
    if (match === null) {
      entries.push({ second, text: line });
      continue;
    }
    second = Math.floor(Date.parse(`${match[1]}Z`) / 1000);
    entries.push({ second, text: match[2] ?? "" });
  }
  return entries;
}

const ran = (step: CiStep) => step.status !== "skipped" && step.startedAt !== null;

const isStepStart = (text: string) =>
  text.startsWith(STEP_START) ||
  text.startsWith(GITEA_STEP_START) ||
  text.startsWith("Post job cleanup.") ||
  text.startsWith("Cleaning up orphan processes");

/**
 * Where a step's lines begin: its own start line within the second it began
 * in. Not `exact` when it printed none, and then only that second is known.
 */
function startOf(
  entries: ReadonlyArray<LogEntry>,
  steps: ReadonlyArray<CiStep>,
  step: CiStep,
): { readonly index: number; readonly exact: boolean } {
  const second = secondOf(step.startedAt);
  if (second === null) return { index: 0, exact: false };
  const first = entries.findIndex((entry) => entry.second >= second);
  if (first === -1) return { index: entries.length, exact: false };
  // Setting up the job has no start line, so the first one in its second is the next step's.
  if (step.number === 1) return { index: first, exact: false };
  const sameSecondBefore = steps.filter(
    (other) =>
      other.number > 1 &&
      other.number < step.number &&
      ran(other) &&
      secondOf(other.startedAt) === second,
  ).length;
  let seen = 0;
  for (let index = first; entries[index]?.second === second; index += 1) {
    if (!isStepStart(entries[index]!.text)) continue;
    if (seen === sameSecondBefore) return { index, exact: true };
    seen += 1;
  }
  return { index: first, exact: false };
}

function sliceStep(
  entries: ReadonlyArray<LogEntry>,
  steps: ReadonlyArray<CiStep>,
  step: CiStep,
): ReadonlyArray<LogEntry> {
  const failed = step.status === "failure" || step.status === "timed-out";
  const from = startOf(entries, steps, step).index;
  const next = steps
    .filter((other) => other.number > step.number && ran(other))
    .toSorted((a, b) => a.number - b.number)[0];
  // The time is cut to whole seconds, so a failure's last line can be stamped just after it.
  const endSecond = secondOf(step.completedAt);
  const afterEnd =
    endSecond === null
      ? -1
      : entries.findIndex((entry) => entry.second > endSecond + (failed ? 1 : 0));
  let to = afterEnd === -1 ? entries.length : afterEnd;
  if (next !== undefined) {
    const nextStart = startOf(entries, steps, next);
    if (nextStart.exact && nextStart.index > from) to = Math.min(to, nextStart.index);
  }
  const lines = entries.slice(from, Math.max(from, to));
  // What failed a step is the last thing it says; cleanup may share its second.
  if (failed) {
    const lastError = lines.findLastIndex((entry) => entry.text.startsWith("##[error]"));
    if (lastError !== -1) return lines.slice(0, lastError + 1);
  }
  return lines;
}

/** The command and its environment, which GitHub prints before a step's own output. */
function withoutCommandHeader(lines: ReadonlyArray<LogEntry>): ReadonlyArray<LogEntry> {
  if (!lines[0]?.text.startsWith(STEP_START)) return lines;
  const end = lines.findIndex((entry) => entry.text.startsWith("##[endgroup]"));
  return end === -1 || end === lines.length - 1 ? lines : lines.slice(end + 1);
}

function toLine(entry: LogEntry): CiLogLine | null {
  // A progress bar rewrites its line; only the last version was left on screen.
  const plain = (entry.text.split("\r").at(-1) ?? "").replace(ESCAPES, "").replace(CONTROLS, "");
  const marker = /^##\[(\w+)\](.*)$/u.exec(plain);
  const kind = marker?.[1];
  if (kind === "endgroup") return null;
  const body = marker === null ? plain : (marker[2] ?? "");
  const text = body.length > MAX_LINE_LENGTH ? `${body.slice(0, MAX_LINE_LENGTH)}...` : body;
  return kind === "error" || kind === "warning" ? { text, level: kind } : { text };
}

/**
 * The last `limit` lines of a step, or of the whole job without one. When the
 * log was cut at the start and the step began before the cut, what is left of
 * it is returned.
 */
export function readStepLog(input: {
  readonly text: string;
  readonly steps: ReadonlyArray<CiStep>;
  readonly stepNumber: number | undefined;
  readonly limit: number;
}): CiJobLog {
  const entries = parseEntries(input.text);
  const step = input.steps.find((candidate) => candidate.number === input.stepNumber);
  const lines = (
    step === undefined ? entries : withoutCommandHeader(sliceStep(entries, input.steps, step))
  ).flatMap((entry) => toLine(entry) ?? []);
  // Test runners space their output out; one blank line in a row is enough.
  const kept = lines.filter(
    (line, index) => line.text.trim() !== "" || (lines[index - 1]?.text.trim() ?? "") !== "",
  );
  if (kept.at(-1)?.text.trim() === "") kept.pop();
  const omitted = Math.max(0, kept.length - input.limit);
  return { lines: kept.slice(omitted), omitted };
}

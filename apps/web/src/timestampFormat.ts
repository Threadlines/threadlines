import { type TimestampFormat } from "@threadlines/contracts/settings";

export function getTimestampFormatOptions(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
): Intl.DateTimeFormatOptions {
  const baseOptions: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" } : {}),
  };

  if (timestampFormat === "locale") {
    return baseOptions;
  }

  return {
    ...baseOptions,
    hour12: timestampFormat === "12-hour",
  };
}

const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimestampFormatter(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
): Intl.DateTimeFormat {
  const cacheKey = `${timestampFormat}:${includeSeconds ? "seconds" : "minutes"}`;
  const cachedFormatter = timestampFormatterCache.get(cacheKey);
  if (cachedFormatter) {
    return cachedFormatter;
  }

  const formatter = new Intl.DateTimeFormat(
    undefined,
    getTimestampFormatOptions(timestampFormat, includeSeconds),
  );
  timestampFormatterCache.set(cacheKey, formatter);
  return formatter;
}

const messageDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const messageDayWithYear = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

export function formatTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  todayStartMs: number,
): string {
  const sent = new Date(isoDate);
  const time = getTimestampFormatter(timestampFormat, true).format(sent);
  if (sent.getTime() >= todayStartMs) return time;
  const day =
    sent.getFullYear() === new Date(todayStartMs).getFullYear() ? messageDay : messageDayWithYear;
  return `${day.format(sent)}\u00a0· ${time}`;
}

export function formatShortTimestamp(isoDate: string, timestampFormat: TimestampFormat): string {
  return getTimestampFormatter(timestampFormat, false).format(new Date(isoDate));
}

const dateTimeFormatterCache = new Map<TimestampFormat, Intl.DateTimeFormat>();

/** A moment on any day, in the user's clock style: "Oct 22, 3:14 PM". */
export function formatDateAndTime(isoDate: string, timestampFormat: TimestampFormat): string {
  let formatter = dateTimeFormatterCache.get(timestampFormat);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      ...getTimestampFormatOptions(timestampFormat, false),
    });
    dateTimeFormatterCache.set(timestampFormat, formatter);
  }
  return formatter.format(new Date(isoDate));
}

/**
 * A moment soon before or after now, in the user's clock style with its day
 * in words: "2:14 PM today", "2:14 PM tomorrow". Further off: "Oct 22, 3:14 PM".
 */
export function formatTimeWithDay(
  isoDate: string,
  nowMs: number,
  timestampFormat: TimestampFormat,
): string {
  const date = new Date(isoDate);
  const now = new Date(nowMs);
  const dayIndex = (value: Date) =>
    Math.round(
      new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime() / 86_400_000,
    );
  const days = dayIndex(date) - dayIndex(now);
  if (days !== 0 && days !== 1) return formatDateAndTime(isoDate, timestampFormat);
  return `${formatShortTimestamp(isoDate, timestampFormat)} ${days === 0 ? "today" : "tomorrow"}`;
}

/**
 * Format a relative time string from an ISO date.
 * Returns `{ value: "20s", suffix: "ago" }` or `{ value: "just now", suffix: null }`
 * so callers can style the numeric portion independently.
 *
 * Every formatter here that measures from now takes `nowMs` and never reads
 * the clock itself. In a component, take it from `useRelativeTimeTick` (or
 * render `RelativeTimeLabel`): the React Compiler caches a call by its
 * arguments, so a label that read `Date.now()` on its own froze until the
 * instant it measured changed.
 */
export function formatRelativeTime(
  isoDate: string,
  nowMs: number,
): { value: string; suffix: string | null } {
  const diffMs = nowMs - new Date(isoDate).getTime();
  if (diffMs < 0) return { value: "just now", suffix: null };
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return { value: "just now", suffix: null };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: `${minutes}m`, suffix: "ago" };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: `${hours}h`, suffix: "ago" };
  const days = Math.floor(hours / 24);
  return { value: `${days}d`, suffix: "ago" };
}

/** "5m ago"; see {@link formatRelativeTime} for where `nowMs` comes from. */
export function formatRelativeTimeLabel(isoDate: string, nowMs: number) {
  const relative = formatRelativeTime(isoDate, nowMs);
  return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
}

/**
 * "5m", "now": the sidebar rows' time, where its place already says it is a
 * moment past and every character comes out of the project name's room.
 */
export function formatRelativeTimeShortLabel(isoDate: string, nowMs: number) {
  const relative = formatRelativeTime(isoDate, nowMs);
  return relative.suffix ? relative.value : "now";
}

/**
 * Relative elapsed duration since an ISO instant, without an "ago" suffix.
 * Useful for labels like "Connected for 3m".
 */
export function formatElapsedDurationLabel(isoDate: string, nowMs: number): string {
  const diffMs = nowMs - new Date(isoDate).getTime();
  if (diffMs <= 0) return "just now";

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;

  const days = Math.floor(hours / 24);
  return `${days}d`;
}

/**
 * Elapsed time for a run that is happening right now: always a duration, never
 * a phrase. {@link formatElapsedDurationLabel} answers "how long ago" and says
 * "just now" for the first few seconds, which reads as nonsense next to a live
 * status ("working · just now") and is a different width every tick.
 */
export function formatWorkingDurationLabel(isoDate: string, nowMs: number): string {
  const diffMs = nowMs - new Date(isoDate).getTime();
  const totalSeconds = Math.max(0, Math.floor(diffMs / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * A finished span at a glance: seconds under a minute, whole minutes under an
 * hour, then hours and minutes ("45s", "11m", "1h 4m"). For a span still
 * running, {@link formatWorkingDurationLabel} keeps the seconds.
 */
export function formatSpanDurationLabel(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * Relative time until an ISO instant (e.g. expiry). Mirrors {@link formatRelativeTime} but for future times.
 */
export function formatRelativeTimeUntil(
  isoDate: string,
  nowMs: number,
): { value: string; suffix: string | null } {
  const diffMs = new Date(isoDate).getTime() - nowMs;
  if (diffMs <= 0) return { value: "Expired", suffix: null };
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return { value: "Soon", suffix: null };
  if (seconds < 60) return { value: `${seconds}s`, suffix: "left" };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: `${minutes}m`, suffix: "left" };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: `${hours}h`, suffix: "left" };
  const days = Math.floor(hours / 24);
  return { value: `${days}d`, suffix: "left" };
}

export function formatRelativeTimeUntilLabel(isoDate: string, nowMs: number): string {
  const relative = formatRelativeTimeUntil(isoDate, nowMs);
  return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
}

/**
 * Countdown for a future instant (e.g. link expiry): "Expires in 4m 12s", with second precision under one hour.
 */
export function formatExpiresInLabel(isoDate: string, nowMs: number): string {
  const diffMs = new Date(isoDate).getTime() - nowMs;
  if (diffMs <= 0) return "Expired";

  const totalSeconds = Math.floor(diffMs / 1000);
  if (totalSeconds < 5) return "Expires in a moment";
  if (totalSeconds < 60) return `Expires in ${totalSeconds}s`;

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `Expires in ${minutes}m` : `Expires in ${minutes}m ${seconds}s`;
  }

  if (totalSeconds < 86_400) {
    const hours = Math.floor(totalSeconds / 3600);
    const rem = totalSeconds % 3600;
    const minutes = Math.floor(rem / 60);
    const seconds = rem % 60;
    const parts = [`${hours}h`];
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return `Expires in ${parts.join(" ")}`;
  }

  const days = Math.floor(totalSeconds / 86_400);
  const remAfterDays = totalSeconds % 86_400;
  if (remAfterDays === 0) return `Expires in ${days}d`;
  const hours = Math.floor(remAfterDays / 3600);
  const rem = remAfterDays % 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;
  const tail: string[] = [];
  if (hours > 0) tail.push(`${hours}h`);
  if (minutes > 0) tail.push(`${minutes}m`);
  if (seconds > 0) tail.push(`${seconds}s`);
  return tail.length > 0 ? `Expires in ${days}d ${tail.join(" ")}` : `Expires in ${days}d`;
}

/** Whether times read on the 12-hour clock: the user's choice, or their locale's. */
export function uses12HourClock(timestampFormat: TimestampFormat): boolean {
  if (timestampFormat !== "locale") return timestampFormat === "12-hour";
  const options = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
  return options.hour12 ?? (options.hourCycle === "h11" || options.hourCycle === "h12");
}

/**
 * Local midnight `daysBack` calendar days before the day `nowMs` falls in
 * (negative looks ahead). Calendar days, not 24-hour steps, so a daylight
 * saving change never lands it at 11pm or 1am.
 */
export function startOfLocalDayMs(nowMs: number, daysBack = 0): number {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
}

/** UTC midnight of the day `daysBack` days before `nowMs`'s day (negative: after). */
export function startOfUtcDayMs(nowMs: number, daysBack = 0): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBack);
}

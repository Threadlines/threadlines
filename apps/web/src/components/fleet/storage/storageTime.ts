import type { TimestampFormat } from "@threadlines/contracts/settings";

import {
  formatDateAndTime,
  formatRelativeTimeLabel,
  formatShortTimestamp,
  startOfLocalDayMs,
} from "../../../timestampFormat";

/** "3:23 AM" for a scan from today, "Dec 21, 3:23 AM" for an older one. */
export function formatScanTime(
  isoDate: string,
  nowMs: number,
  timestampFormat: TimestampFormat,
): string {
  return Date.parse(isoDate) >= startOfLocalDayMs(nowMs)
    ? formatShortTimestamp(isoDate, timestampFormat)
    : formatDateAndTime(isoDate, timestampFormat);
}

/** "Used 2d ago", then why it stays when that is known. */
export function describeUse(
  entry: { readonly usedAt?: string | undefined; readonly note?: string | undefined },
  nowMs: number,
): string | undefined {
  const used = entry.usedAt && `Used ${formatRelativeTimeLabel(entry.usedAt, nowMs)}`;
  return [used, entry.note].filter(Boolean).join(". ") || undefined;
}

/** "Scanned at 3:23 AM", or "Scanned Dec 21, 3:23 AM". */
export function describeScannedAt(
  isoDate: string,
  nowMs: number,
  timestampFormat: TimestampFormat,
): string {
  const at = Date.parse(isoDate) >= startOfLocalDayMs(nowMs) ? "at " : "";
  return `Scanned ${at}${formatScanTime(isoDate, nowMs, timestampFormat)}`;
}

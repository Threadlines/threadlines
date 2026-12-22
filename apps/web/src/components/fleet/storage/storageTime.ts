import type { TimestampFormat } from "@threadlines/contracts/settings";

import {
  formatDateAndTime,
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

/** "Scanned at 3:23 AM", or "Scanned Dec 21, 3:23 AM". */
export function describeScannedAt(
  isoDate: string,
  nowMs: number,
  timestampFormat: TimestampFormat,
): string {
  const at = Date.parse(isoDate) >= startOfLocalDayMs(nowMs) ? "at " : "";
  return `Scanned ${at}${formatScanTime(isoDate, nowMs, timestampFormat)}`;
}

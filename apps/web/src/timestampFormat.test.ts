import { describe, expect, it } from "vite-plus/test";

import {
  formatElapsedDurationLabel,
  formatWorkingDurationLabel,
  formatExpiresInLabel,
  formatRelativeTimeShortLabel,
  formatRelativeTimeUntilLabel,
  formatTimeWithDay,
  formatTimestamp,
  getTimestampFormatOptions,
} from "./timestampFormat";

const NOW = Date.parse("2026-04-07T12:00:00.000Z");

describe("getTimestampFormatOptions", () => {
  it("omits hour12 when locale formatting is requested", () => {
    expect(getTimestampFormatOptions("locale", true)).toEqual({
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
  });

  it("builds a 12-hour formatter with seconds when requested", () => {
    expect(getTimestampFormatOptions("12-hour", true)).toEqual({
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  });

  it("builds a 24-hour formatter without seconds when requested", () => {
    expect(getTimestampFormatOptions("24-hour", false)).toEqual({
      hour: "numeric",
      minute: "2-digit",
      hour12: false,
    });
  });
});

describe("formatTimestamp", () => {
  const today = new Date(2026, 3, 7).getTime();

  it("keeps the time alone starting at local midnight", () => {
    const sent = new Date(today);
    expect(formatTimestamp(sent.toISOString(), "locale", today)).toBe(
      sent.toLocaleTimeString(undefined, getTimestampFormatOptions("locale", true)),
    );
  });

  it("dates the last second of yesterday without changing the clock format", () => {
    const sent = new Date(today - 1000);
    const day = sent.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    for (const format of ["12-hour", "24-hour"] as const) {
      const time = sent.toLocaleTimeString(undefined, getTimestampFormatOptions(format, true));
      expect(formatTimestamp(sent.toISOString(), format, today)).toBe(`${day}\u00a0· ${time}`);
    }
  });

  it("includes the year across New Year's Eve", () => {
    const sent = new Date(2025, 11, 31, 23, 59, 59);
    const day = sent.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    const time = sent.toLocaleTimeString(undefined, getTimestampFormatOptions("24-hour", true));
    expect(formatTimestamp(sent.toISOString(), "24-hour", new Date(2026, 0, 1).getTime())).toBe(
      `${day}\u00a0· ${time}`,
    );
  });
});

describe("formatRelativeTimeUntilLabel", () => {
  it("returns Expired when the instant is in the past", () => {
    expect(formatRelativeTimeUntilLabel("2026-04-07T11:59:00.000Z", NOW)).toBe("Expired");
  });

  it("formats seconds remaining", () => {
    expect(formatRelativeTimeUntilLabel("2026-04-07T12:00:45.000Z", NOW)).toBe("45s left");
  });

  it("formats minutes remaining", () => {
    expect(formatRelativeTimeUntilLabel("2026-04-07T12:15:00.000Z", NOW)).toBe("15m left");
  });

  it("formats hours remaining", () => {
    expect(formatRelativeTimeUntilLabel("2026-04-07T18:00:00.000Z", NOW)).toBe("6h left");
  });
});

describe("formatRelativeTimeShortLabel", () => {
  it("drops the ago, and says now for the last minute", () => {
    expect(formatRelativeTimeShortLabel("2026-04-07T11:25:00.000Z", NOW)).toBe("35m");
    expect(formatRelativeTimeShortLabel("2026-04-04T12:00:00.000Z", NOW)).toBe("3d");
    expect(formatRelativeTimeShortLabel("2026-04-07T11:59:30.000Z", NOW)).toBe("now");
  });
});

describe("formatExpiresInLabel", () => {
  it("returns Expired when the instant is in the past", () => {
    expect(formatExpiresInLabel("2026-04-07T11:59:00.000Z", NOW)).toBe("Expired");
  });

  it("uses sub-minute second count", () => {
    expect(formatExpiresInLabel("2026-04-07T12:00:45.000Z", NOW)).toBe("Expires in 45s");
  });

  it("uses minutes and seconds under one hour", () => {
    expect(formatExpiresInLabel("2026-04-07T12:04:12.000Z", NOW)).toBe("Expires in 4m 12s");
    expect(formatExpiresInLabel("2026-04-07T12:15:00.000Z", NOW)).toBe("Expires in 15m");
  });

  it("uses hours with minute and second remainder", () => {
    expect(formatExpiresInLabel("2026-04-07T14:02:03.000Z", NOW)).toBe("Expires in 2h 2m 3s");
    expect(formatExpiresInLabel("2026-04-07T18:00:00.000Z", NOW)).toBe("Expires in 6h");
  });
});

describe("formatWorkingDurationLabel", () => {
  it("always reads as a duration, including the first seconds of a run", () => {
    const at = (iso: string) => formatWorkingDurationLabel(iso, NOW);

    // The relative formatter would say "just now" here, which is not a length.
    expect(at("2026-04-07T12:00:00.000Z")).toBe("0s");
    expect(at("2026-04-07T11:59:57.000Z")).toBe("3s");
    expect(at("2026-04-07T11:58:55.000Z")).toBe("1m 5s");
    expect(at("2026-04-07T11:55:00.000Z")).toBe("5m");
    expect(at("2026-04-07T10:30:00.000Z")).toBe("1h 30m");
  });
});

describe("formatElapsedDurationLabel", () => {
  it("returns just now when the instant is current or in the future", () => {
    expect(formatElapsedDurationLabel("2026-04-07T12:00:00.000Z", NOW)).toBe("just now");
    expect(formatElapsedDurationLabel("2026-04-07T12:01:00.000Z", NOW)).toBe("just now");
  });

  it("formats seconds, minutes, hours, and days", () => {
    expect(formatElapsedDurationLabel("2026-04-07T11:59:45.000Z", NOW)).toBe("15s");
    expect(formatElapsedDurationLabel("2026-04-07T11:45:00.000Z", NOW)).toBe("15m");
    expect(formatElapsedDurationLabel("2026-04-07T06:00:00.000Z", NOW)).toBe("6h");
    expect(formatElapsedDurationLabel("2026-04-03T12:00:00.000Z", NOW)).toBe("4d");
  });
});

describe("formatTimeWithDay", () => {
  it("names today and tomorrow in words, and dates anything further", () => {
    const now = new Date(2026, 10, 18, 14, 14).getTime();
    const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 14).toISOString();
    expect(formatTimeWithDay(at(18, 16), now, "12-hour")).toMatch(/^4:14\sPM today$/);
    expect(formatTimeWithDay(at(19, 14), now, "12-hour")).toMatch(/^2:14\sPM tomorrow$/);
    expect(formatTimeWithDay(at(19, 14), now, "24-hour")).toBe("14:14 tomorrow");
    expect(formatTimeWithDay(at(21, 14), now, "12-hour")).not.toMatch(/today|tomorrow/);
  });
});

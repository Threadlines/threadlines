import { describe, expect, it } from "vite-plus/test";

import {
  MAX_COOKIE_IMPORT_BYTES,
  MAX_COOKIE_IMPORT_COUNT,
  parseCookieImportFile,
} from "./cookieImport.ts";

const NOW = 1_800_000_000;

describe("parseCookieImportFile", () => {
  it("parses Playwright storageState.json and filters expired or malformed cookies", () => {
    const raw = JSON.stringify({
      cookies: [
        {
          name: "session_id",
          value: "abc123",
          domain: ".app.example.com",
          path: "/",
          expires: NOW + 3600,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
        {
          name: "local_dev",
          value: "1",
          domain: "localhost",
          path: "/dashboard",
          expires: -1,
          httpOnly: false,
          secure: false,
          sameSite: "None",
        },
        {
          name: "expired",
          value: "old",
          domain: "example.com",
          path: "/",
          expires: NOW - 10,
          httpOnly: false,
          secure: true,
        },
        {
          name: "bad;name",
          value: "x",
          domain: "example.com",
          path: "/",
        },
      ],
    });

    const parsed = parseCookieImportFile(raw, NOW);
    expect(parsed.skipped).toBe(2);
    expect(parsed.hosts).toEqual(["app.example.com", "localhost"]);
    expect(parsed.cookies).toEqual([
      {
        url: "https://app.example.com/",
        name: "session_id",
        value: "abc123",
        domain: "app.example.com",
        path: "/",
        secure: true,
        httpOnly: true,
        expirationDate: NOW + 3600,
        sameSite: "lax",
      },
      {
        url: "http://localhost/dashboard",
        name: "local_dev",
        value: "1",
        path: "/dashboard",
        secure: false,
        httpOnly: false,
        // SameSite=None without Secure is downgraded to unspecified.
        sameSite: "unspecified",
      },
    ]);
  });

  it("parses Cookie-Editor JSON arrays including millisecond timestamps", () => {
    const raw = JSON.stringify([
      {
        name: "auth",
        value: "tok",
        domain: "api.example.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
        expirationDate: (NOW + 120) * 1000,
        sameSite: "no_restriction",
      },
    ]);

    const parsed = parseCookieImportFile(raw, NOW);
    expect(parsed.skipped).toBe(0);
    expect(parsed.hosts).toEqual(["api.example.com"]);
    expect(parsed.cookies[0]).toEqual({
      url: "https://api.example.com/",
      name: "auth",
      value: "tok",
      path: "/",
      secure: true,
      httpOnly: true,
      expirationDate: NOW + 120,
      sameSite: "no_restriction",
    });
  });

  it("parses Netscape cookies.txt including #HttpOnly_ entries", () => {
    const raw = [
      "# Netscape HTTP Cookie File",
      `#HttpOnly_.example.org\tTRUE\t/\tTRUE\t${NOW + 600}\tsid\tval=1`,
      `127.0.0.1\tFALSE\t/app\tFALSE\t0\tdev\tok`,
      `example.org\tFALSE\t/\tTRUE\t${NOW - 5}\tstale\tno`,
    ].join("\n");

    const parsed = parseCookieImportFile(raw, NOW);
    expect(parsed.skipped).toBe(1);
    expect(parsed.hosts).toEqual(["127.0.0.1", "example.org"]);
    expect(parsed.cookies).toEqual([
      {
        url: "https://example.org/",
        name: "sid",
        value: "val=1",
        domain: "example.org",
        path: "/",
        secure: true,
        httpOnly: true,
        expirationDate: NOW + 600,
      },
      {
        url: "http://127.0.0.1/app",
        name: "dev",
        value: "ok",
        path: "/app",
        secure: false,
        httpOnly: false,
      },
    ]);
  });

  it("enforces file size and cookie count caps", () => {
    expect(() => parseCookieImportFile("a".repeat(MAX_COOKIE_IMPORT_BYTES + 1), NOW)).toThrow(
      /2 MiB/,
    );
    const tooMany = Array.from({ length: MAX_COOKIE_IMPORT_COUNT + 1 }, (_, i) => ({
      name: `c${i}`,
      value: "1",
      domain: "localhost",
      path: "/",
    }));
    expect(() => parseCookieImportFile(JSON.stringify(tooMany), NOW)).toThrow(/limit/);
  });

  it("skips CHIPS partitioned cookies and JSON entries with missing or non-string values", () => {
    const raw = JSON.stringify([
      {
        name: "partitioned_sid",
        value: "secret",
        domain: "auth.example.com",
        path: "/",
        secure: true,
        partitionKey: { topLevelSite: "https://embed.example.org" },
      },
      {
        name: "missing_value",
        domain: "example.com",
        path: "/",
      },
      {
        name: "numeric_value",
        value: 12345,
        domain: "example.com",
        path: "/",
      },
      {
        name: "valid_sid",
        value: "ok",
        domain: "example.com",
        path: "/",
        secure: true,
      },
    ]);

    const parsed = parseCookieImportFile(raw, NOW);
    expect(parsed.skipped).toBe(3);
    expect(parsed.cookies).toHaveLength(1);
    expect(parsed.cookies[0]?.name).toBe("valid_sid");
  });
});

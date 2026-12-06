import { describe, expect, it } from "vite-plus/test";

import {
  boundConsoleText,
  extractDiagnosticOrigin,
  isBodyCaptureOriginAllowed,
  isTextLikeMimeType,
  sanitizeDiagnosticUrl,
  truncateUtf8Text,
} from "./networkDiagnostics.ts";

describe("networkDiagnostics", () => {
  it("strips embedded credentials and redacts sensitive query parameters", () => {
    expect(
      sanitizeDiagnosticUrl(
        "https://alice:hunter2@localhost:3000/callback?code=abc&state=ok&access_token=secret&page=2",
      ),
    ).toBe(
      "https://localhost:3000/callback?code=%5Bredacted%5D&state=ok&access_token=%5Bredacted%5D&page=2",
    );
    expect(sanitizeDiagnosticUrl("http://localhost:5173/api/items?sort=asc")).toBe(
      "http://localhost:5173/api/items?sort=asc",
    );
    expect(sanitizeDiagnosticUrl("data:text/plain;base64,c2VjcmV0LWRhdGE=")).toBe(
      "data:text/plain;base64,[omitted]",
    );
    expect(sanitizeDiagnosticUrl(`https://example.com/${"x".repeat(3000)}`).length).toBeLessThan(
      2_100,
    );
    expect(extractDiagnosticOrigin("https://alice:hunter2@example.com:8443/a?token=1")).toBe(
      "https://example.com:8443",
    );
    expect(extractDiagnosticOrigin("data:text/plain,hi")).toBeNull();
  });

  it("allows body capture only for private/loopback hosts or the page's own origin", () => {
    expect(
      isBodyCaptureOriginAllowed("http://localhost:3000/api/users", "http://localhost:5173/"),
    ).toEqual({ ok: true });
    expect(
      isBodyCaptureOriginAllowed("https://api.example.com/v1", "https://api.example.com/app"),
    ).toEqual({ ok: true });
    expect(
      isBodyCaptureOriginAllowed("https://api.stripe.com/v1/tokens", "http://localhost:5173/").ok,
    ).toBe(false);
    expect(
      isBodyCaptureOriginAllowed(
        "http://169.254.169.254/latest/meta-data/",
        "http://localhost:5173/",
      ).ok,
    ).toBe(false);
    expect(isBodyCaptureOriginAllowed("data:text/plain,hi", "http://localhost:5173/").ok).toBe(
      false,
    );
  });

  it("allows text-like MIME types and rejects binary media", () => {
    expect(isTextLikeMimeType("application/json; charset=utf-8")).toBe(true);
    expect(isTextLikeMimeType("application/problem+json")).toBe(true);
    expect(isTextLikeMimeType("text/html")).toBe(true);
    expect(isTextLikeMimeType("image/svg+xml")).toBe(true);
    expect(isTextLikeMimeType("image/png")).toBe(false);
    expect(isTextLikeMimeType("application/octet-stream")).toBe(false);
    expect(isTextLikeMimeType(null)).toBe(false);
  });

  it("truncates multi-byte UTF-8 text cleanly within byte budget", () => {
    const cjk = "日本語テスト".repeat(20);
    const out = truncateUtf8Text(cjk, 25);
    expect(out.truncated).toBe(true);
    expect(out.bytes).toBeLessThanOrEqual(25);
    expect(Buffer.byteLength(out.text, "utf8")).toBe(out.bytes);
    expect(boundConsoleText("a".repeat(2500), 100).length).toBeLessThan(120);
  });
});

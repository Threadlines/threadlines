import { describe, expect, it } from "vite-plus/test";

import {
  buildFlowRecorderScript,
  FLOW_RECORDER_TEARDOWN_SCRIPT,
  isSensitiveFieldMeta,
  parseFlowRecorderPayload,
  toFlowEvent,
} from "./flowRecorderScript.ts";

describe("flowRecorderScript", () => {
  it("classifies password, token, card, and OTP fields as sensitive", () => {
    expect(isSensitiveFieldMeta({ type: "password" })).toBe(true);
    expect(isSensitiveFieldMeta({ type: "text", name: "api_key" })).toBe(true);
    expect(isSensitiveFieldMeta({ type: "text", autocomplete: "one-time-code" })).toBe(true);
    expect(isSensitiveFieldMeta({ type: "text", label: "Credit Card CVV" })).toBe(true);
    expect(isSensitiveFieldMeta({ type: "text", id: "authToken" })).toBe(true);
    expect(isSensitiveFieldMeta({ type: "text", name: "search", label: "Search docs" })).toBe(
      false,
    );
    expect(isSensitiveFieldMeta({ type: "email", name: "email" })).toBe(false);
  });

  it("authenticates payloads with the per-recording token and rejects spoofing", () => {
    const token = "a".repeat(32);
    expect(
      parseFlowRecorderPayload(
        JSON.stringify({ token: "wrong", kind: "click", selector: "#btn" }),
        token,
      ),
    ).toBeNull();
    expect(parseFlowRecorderPayload("not-json", token)).toBeNull();
    expect(
      parseFlowRecorderPayload(JSON.stringify({ token, kind: "eval", selector: "#btn" }), token),
    ).toBeNull();

    const parsed = parseFlowRecorderPayload(
      JSON.stringify({
        token,
        kind: "input",
        selector: "#password",
        role: "password",
        label: "Password",
        valueSummary: "[redacted]",
      }),
      token,
    );
    expect(parsed).toEqual({
      kind: "input",
      selector: "#password",
      role: "password",
      label: "Password",
      valueSummary: "[redacted]",
    });
    expect(toFlowEvent(parsed!, 1250.4, "http://localhost:3000/login")).toEqual({
      atMs: 1250,
      kind: "input",
      url: "http://localhost:3000/login",
      selector: "#password",
      role: "password",
      label: "Password",
      valueSummary: "[redacted]",
    });
  });

  it("builds valid syntactically sound recorder and teardown scripts", () => {
    const script = buildFlowRecorderScript("f".repeat(32));
    expect(() => new Function(script)).not.toThrow();
    expect(() => new Function(FLOW_RECORDER_TEARDOWN_SCRIPT)).not.toThrow();
  });
});

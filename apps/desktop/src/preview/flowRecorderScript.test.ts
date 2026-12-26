import { describe, expect, it } from "vite-plus/test";

import { parseFlowRecorderPayload } from "./flowRecorderScript.ts";

describe("flowRecorderScript", () => {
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
  });
});

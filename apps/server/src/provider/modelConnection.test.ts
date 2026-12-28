import { describe, expect, it } from "vite-plus/test";

import { modelRetryMessage } from "./modelConnection.ts";

describe("modelRetryMessage", () => {
  it("says in plain words that the connection or the answer broke off, and passes on other reasons", () => {
    expect(
      modelRetryMessage({
        agent: "OpenCode",
        attempt: 4,
        reason: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
      }),
    ).toBe(
      "OpenCode can't reach its model. Check your internet connection. Trying again (attempt 4).",
    );
    expect(
      modelRetryMessage({
        agent: "OpenCode",
        attempt: 2,
        reason: "OpenAI Chat stream ended without finish_reason",
      }),
    ).toBe("The model's answer was cut off. OpenCode is trying again (attempt 2).");
    expect(
      modelRetryMessage({ agent: "Pi", attempt: 1, maxAttempts: 3, reason: "Overloaded" }),
    ).toBe("Pi is retrying the model request (attempt 1 of 3): Overloaded");
  });
});

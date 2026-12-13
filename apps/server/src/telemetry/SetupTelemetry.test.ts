import { SetupTelemetryEvent } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { recordSetupEvent } from "./SetupTelemetry.ts";

describe("setup telemetry", () => {
  const decode = Schema.decodeUnknownSync(SetupTelemetryEvent);
  it("only records the allowed properties", () => {
    const record = vi.fn(() => Effect.void);
    const analytics = { record, flush: Effect.void };
    const shown = { step: "agents", isFirstRun: true, anyAgentFound: false, anyAgentReady: false };
    const finished = { isFirstRun: false, destination: "general_chat", connectSkipped: true };
    for (const event of [
      { kind: "step_shown", ...shown },
      { kind: "finished", ...finished },
      { kind: "dismissed", step: "connect" },
    ]) {
      const input = decode({ ...event, path: "/private", repo: "secret" });
      const extra = { ...input, account: "secret" };
      Effect.runSync(recordSetupEvent(analytics, extra));
    }
    expect(record.mock.calls).toEqual([
      ["setup.step_shown", shown],
      ["setup.finished", finished],
      ["setup.dismissed", { step: "connect" }],
    ]);
  });
  it("rejects free text and mistyped fields", () => {
    expect(() =>
      decode({ kind: "finished", destination: "folder", connectSkipped: true }),
    ).toThrow();
    expect(() => decode({ kind: "dismissed", step: "/path" })).toThrow();
    expect(() =>
      decode({ kind: "finished", isFirstRun: true, destination: "repo", connectSkipped: false }),
    ).toThrow();
    expect(() =>
      decode({
        kind: "step_shown",
        step: "folder",
        isFirstRun: true,
        anyAgentReady: true,
        anyAgentFound: "user",
      }),
    ).toThrow();
  });
  it("honors live opt-out", () => {
    const record = vi.fn(() => Effect.void);
    Effect.runSync(
      recordSetupEvent(
        {
          record,
          flush: Effect.void,
          consent: { isEnabledSync: () => false, onDisabled: () => () => {} },
        },
        { kind: "finished", isFirstRun: true, destination: "folder", connectSkipped: false },
      ),
    );
    expect(record).not.toHaveBeenCalled();
  });
});

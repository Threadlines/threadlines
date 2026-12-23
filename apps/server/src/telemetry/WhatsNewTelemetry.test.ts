import { WhatsNewTelemetryEvent } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { recordWhatsNewEvent } from "./WhatsNewTelemetry.ts";

const decode = Schema.decodeUnknownSync(WhatsNewTelemetryEvent);

describe("what's new telemetry", () => {
  it("records only known targets and the allowed properties", () => {
    const record = vi.fn(() => Effect.void);
    const analytics = { record, flush: Effect.void };
    for (const event of [
      { kind: "notice_shown" },
      { kind: "opened", from: "notice" },
      { kind: "show_me_clicked", version: "0.15.0", target: "place:computer.chrome" },
      { kind: "show_me_clicked", version: "0.15.0", target: "place:my-secret-project" },
    ]) {
      const extra = { ...decode({ ...event, path: "/private" }), account: "secret" };
      Effect.runSync(recordWhatsNewEvent(analytics, extra));
    }
    expect(record.mock.calls).toEqual([
      ["whats_new.notice_shown", {}],
      ["whats_new.opened", { from: "notice" }],
      ["whats_new.show_me_clicked", { version: "0.15.0", target: "place:computer.chrome" }],
    ]);
    expect(() => decode({ kind: "opened", from: "/private" })).toThrow();
    // A phone number has the shape of a version, but no version is that long.
    const target = "place:computer.chrome";
    expect(() => decode({ kind: "show_me_clicked", version: "212.555.1234", target })).toThrow();
  });

  it("sends nothing once analytics are off", () => {
    const record = vi.fn(() => Effect.void);
    const consent = { isEnabledSync: () => false, onDisabled: () => () => {} };
    Effect.runSync(
      recordWhatsNewEvent({ record, flush: Effect.void, consent }, { kind: "notice_shown" }),
    );
    expect(record).not.toHaveBeenCalled();
  });
});

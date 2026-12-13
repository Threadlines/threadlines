import { ProviderInstanceId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountDrafts,
  accountError,
  type AccountDraft,
  selectedAccounts,
} from "./usageSwitchDraft";

const saved = {
  instanceId: ProviderInstanceId.make("simulated"),
  capPercent: 75,
  releaseHours: 0,
  modelCaps: { Fable: 80, Opus: 60 },
};
const [draft] = accountDrafts([], [saved]);

describe("automatic switching drafts", () => {
  it("round-trips settings for a missing account until it is explicitly removed", () => {
    expect(draft).toMatchObject({ selected: true, hours: "0" });
    expect(selectedAccounts([draft!])).toEqual([saved]);
    expect(selectedAccounts([{ ...draft!, selected: false }])).toEqual([]);
  });

  it("accepts inclusive bounds and rejects empty, fractional and out-of-range values", () => {
    const error = (fields: Partial<AccountDraft>) => accountError({ ...draft!, ...fields });
    expect(error({ cap: "1", hours: "0" })).toBeNull();
    expect(error({ cap: "100", hours: "24" })).toBeNull();
    for (const cap of ["", "0", "101", "50.5", "1e1"]) {
      expect(error({ cap })).not.toBeNull();
      expect(error({ families: [{ id: "test", name: "Fable", cap }] })).not.toBeNull();
    }
    for (const hours of ["", "-1", "25", "0.5"]) expect(error({ hours })).not.toBeNull();
    expect(error({ selected: false, hours: "" })).toBeNull();
  });
});

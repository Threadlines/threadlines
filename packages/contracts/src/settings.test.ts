import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ClientSettingsPatch,
  ClientSettingsSchema,
  CursorSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("usage switching settings", () => {
  it("rejects duplicate account entries", () => {
    expect(() =>
      decodeServerSettingsPatch({
        usageSwitchAccounts: [{ instanceId: "one" }, { instanceId: "one" }],
      }),
    ).toThrow();
  });
});

describe("ClientSettings defaults", () => {
  it("can save every client setting: a key the patch lacks is dropped on the way to storage", () => {
    expect(Object.keys(ClientSettingsPatch.fields).toSorted()).toEqual(
      Object.keys(ClientSettingsSchema.fields).toSorted(),
    );
  });
});

describe("CursorSettings.binaryPath", () => {
  const decodeCursorSettings = Schema.decodeUnknownSync(CursorSettings);

  it("runs cursor-agent by default and for the retired `agent` default saved settings hold", () => {
    expect(decodeCursorSettings({}).binaryPath).toBe("cursor-agent");
    expect(decodeCursorSettings({ binaryPath: "agent" }).binaryPath).toBe("cursor-agent");
    expect(decodeCursorSettings({ binaryPath: "/usr/local/bin/agent" }).binaryPath).toBe(
      "/usr/local/bin/agent",
    );
  });
});

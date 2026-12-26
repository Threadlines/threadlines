import { describe, expect, it } from "vite-plus/test";

import { deleteEnvVars, readEnvVar, setEnvVar } from "./ProviderInstanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it("handles case-insensitive environment keys on Windows and exact keys on POSIX", () => {
    const winEnv: NodeJS.ProcessEnv = {
      anthropic_api_key: "secret",
      Anthropic_Auth_Token: "token",
      opencode_db: "C:\\old\\opencode.db",
      KEEP: "1",
    };
    expect(readEnvVar(winEnv, "OPENCODE_DB", "win32")).toBe("C:\\old\\opencode.db");
    deleteEnvVars(winEnv, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], "win32");
    setEnvVar(winEnv, "OPENCODE_DB", "C:\\new\\opencode.db", "win32");
    expect(winEnv).toEqual({ KEEP: "1", OPENCODE_DB: "C:\\new\\opencode.db" });

    const posixEnv: NodeJS.ProcessEnv = { anthropic_api_key: "keep", ANTHROPIC_API_KEY: "drop" };
    deleteEnvVars(posixEnv, ["ANTHROPIC_API_KEY"], "darwin");
    expect(posixEnv).toEqual({ anthropic_api_key: "keep" });
  });
});

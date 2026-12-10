import { describe, expect, it, vi } from "vite-plus/test";

import {
  deleteEnvVars,
  mergeProviderInstanceEnvironment,
  readEnvVar,
  refreshProviderInstanceEnvironment,
  setEnvVar,
  withNonInteractiveAgentGitEnv,
} from "./ProviderInstanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it("refreshes inherited PATH for existing runtimes while retaining an instance override", () => {
    const inherited = { PATH: "/old/bin" };
    const overridden = { PATH: "/custom/bin" };
    vi.stubEnv("PATH", "/new/bin");
    try {
      refreshProviderInstanceEnvironment(undefined, inherited);
      refreshProviderInstanceEnvironment(
        [{ name: "PATH", value: "/custom/bin", sensitive: false }],
        overridden,
      );
      expect(inherited.PATH).toBe("/new/bin");
      expect(overridden.PATH).toBe("/custom/bin");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("overrides inherited environment values and preserves empty strings", () => {
    expect(
      mergeProviderInstanceEnvironment(
        [
          { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
          { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
        ],
        { ANTHROPIC_API_KEY: "inherited", PATH: "/bin" },
      ),
    ).toMatchObject({
      OPENROUTER_API_KEY: "sk-or-test",
      ANTHROPIC_API_KEY: "",
      PATH: "/bin",
    });
  });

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

  it("applies non-interactive git defaults over inherited shell values while respecting instance overrides", () => {
    const inherited: NodeJS.ProcessEnv = {
      PATH: "/bin",
      GIT_EDITOR: "code --wait",
      GIT_SEQUENCE_EDITOR: "vim",
      GIT_TERMINAL_PROMPT: "1",
    };
    const defaulted = withNonInteractiveAgentGitEnv(inherited, "darwin");
    expect(defaulted).toMatchObject({
      PATH: "/bin",
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: ":",
      GIT_SEQUENCE_EDITOR: ":",
    });
    // Does not mutate the original inherited env.
    expect(inherited.GIT_EDITOR).toBe("code --wait");

    const overridden = mergeProviderInstanceEnvironment(
      [{ name: "GIT_EDITOR", value: "true", sensitive: false }],
      defaulted,
    );
    expect(overridden.GIT_EDITOR).toBe("true");
    expect(overridden.GIT_TERMINAL_PROMPT).toBe("0");
    expect(overridden.GIT_SEQUENCE_EDITOR).toBe(":");
  });
});

export const THREADLINES_GITHUB_CLI_ENV = {
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_TELEMETRY: "0",
  // Neutralize ambient shell defaults so Threadlines always targets the host
  // explicitly chosen for a call instead of inheriting a global override.
  GH_HOST: "",
  GH_REPO: "",
} as const satisfies NodeJS.ProcessEnv;

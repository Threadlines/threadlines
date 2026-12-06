/**
 * Which agents can hold extra accounts, and where each keeps one.
 *
 * An agent qualifies only when a per-process setting or per-instance
 * credential store keeps its login isolated without touching `HOME`, and its
 * sign-in honors the same boundary. fx (`FX_OAUTH_SESSION_V1`, paths derived
 * from `HOME`) keeps one login per user in the OS keychain, so it doesn't.
 *
 * @module providerAccounts
 */

/** Drivers that offer "Add another account", in Settings order. */
export const PROVIDER_ACCOUNT_DRIVER_KINDS = [
  "codex",
  "claudeAgent",
  "cursor",
  "opencode",
  "antigravity",
] as const;

const PROVIDER_ACCOUNT_DRIVER_SET: ReadonlySet<string> = new Set(PROVIDER_ACCOUNT_DRIVER_KINDS);

export function supportsProviderAccounts(driver: string): boolean {
  return PROVIDER_ACCOUNT_DRIVER_SET.has(driver);
}

/**
 * The instance config key that holds an account's folder: Codex's shadow
 * home, Claude's `CLAUDE_CONFIG_DIR`, OpenCode's database folder. `null` for
 * Antigravity and Grok Build, which already keep every instance in its own profile.
 */
export function providerAccountFolderField(
  driver: string,
): "shadowHomePath" | "accountFolder" | null {
  switch (driver) {
    case "codex":
      return "shadowHomePath";
    case "claudeAgent":
    case "opencode":
      return "accountFolder";
    default:
      return null;
  }
}

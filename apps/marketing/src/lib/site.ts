export const SITE_URL = "https://www.threadlines.dev";

export const SITE_NAME = "Threadlines";

export const DEFAULT_SITE_DESCRIPTION =
  "Threadlines is a free, open-source ADE (agentic development environment) for Claude Code, Codex, OpenCode, Grok Build, and other coding agents. Run them in one desktop app, with pull requests, a live browser, and Git beside the chat.";

/**
 * Link previews are cached by URL: bump this whenever the share images are
 * rendered again (lib/shareImages.ts), so X, Slack and the rest fetch the new
 * pictures.
 */
export const SHARE_IMAGE_VERSION = 3;

/** The main share image, for every page without its own. */
export const SITE_SOCIAL_IMAGE = `/og.png?v=${SHARE_IMAGE_VERSION}`;

export const SITE_TWITTER_HANDLE = "@threadlinesdev";

export const SITE_GITHUB_URL = "https://github.com/Threadlines/threadlines";

export const SITE_X_URL = "https://x.com/threadlinesdev";

export const SITE_CLAUDE_CONNECTOR_URL = "https://claude.ai/directory/connectors/threadlines";

export function absoluteSiteUrl(path: string): string {
  return new URL(path, SITE_URL).toString();
}

/** The schema.org id every page's structured data uses to point at the publisher. */
export const ORGANIZATION_ID = absoluteSiteUrl("/#organization");

/** The schema.org id of the app itself, so agent pages can say what they are about. */
export const APPLICATION_ID = absoluteSiteUrl("/#application");

import { claudeCodexGuide, claudeCodexGuidePath } from "../lib/claudeCodexGuide";
import { gamesGuide, gamesGuidePath } from "../lib/vibeCodingGamesGuide";
import type { APIRoute } from "astro";
import { getPublishedChangelog } from "../lib/publishedChangelog";

import { agentPath, AGENTS } from "../lib/agents";
import { changelogEntryPath } from "../lib/changelog";
import { comparisonPath, COMPARISONS } from "../lib/comparisons";
import { absoluteSiteUrl } from "../lib/site";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function urlEntry(path: string, lastModified?: Date): string {
  const lastModifiedElement = lastModified
    ? `<lastmod>${escapeXml(lastModified.toISOString())}</lastmod>`
    : "";
  return `<url><loc>${escapeXml(absoluteSiteUrl(path))}</loc>${lastModifiedElement}</url>`;
}

export const GET: APIRoute = async () => {
  const changelogEntries = await getPublishedChangelog();
  const urls = [
    urlEntry("/"),
    urlEntry("/download"),
    urlEntry(claudeCodexGuidePath, new Date(claudeCodexGuide.modified)),
    urlEntry(gamesGuidePath, new Date(gamesGuide.modified)),
    urlEntry("/agents"),
    ...AGENTS.map((agent) => urlEntry(agentPath(agent))),
    urlEntry("/compare"),
    ...COMPARISONS.map((comparison) =>
      urlEntry(comparisonPath(comparison), new Date(comparison.checkedOn)),
    ),
    urlEntry("/changelog"),
    urlEntry("/docs/assistants"),
    urlEntry("/support"),
    urlEntry("/privacy"),
    urlEntry("/terms"),
    ...changelogEntries.map((entry) => urlEntry(changelogEntryPath(entry), entry.data.date)),
  ];
  const body = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`;

  return new Response(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
};

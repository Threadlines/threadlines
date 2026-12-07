import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AzureDevOpsIssueProvider from "./AzureDevOpsIssueProvider.ts";
import * as GitHubIssueProvider from "./GitHubIssueProvider.ts";
import * as GitLabIssueProvider from "./GitLabIssueProvider.ts";
import { fromIssueProviders, IssueProviderRegistry } from "./IssueProvider.ts";

/**
 * The source control providers with native issue trackers (GitHub, GitLab, and
 * Azure DevOps Boards). Bitbucket Cloud removed its native issue tracker API in
 * August 2026 and is reported transparently by IssueService as unsupported.
 */
export const make = Effect.map(
  Effect.all(
    [GitHubIssueProvider.make(), GitLabIssueProvider.make(), AzureDevOpsIssueProvider.make()],
    { concurrency: 1 },
  ),
  (providers) => fromIssueProviders(providers),
);

export const layer = Layer.effect(IssueProviderRegistry, make);

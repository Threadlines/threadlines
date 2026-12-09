import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AzureDevOpsIssueProvider from "./AzureDevOpsIssueProvider.ts";
import * as GiteaIssueProvider from "./GiteaIssueProvider.ts";
import * as GitHubIssueProvider from "./GitHubIssueProvider.ts";
import * as GitLabIssueProvider from "./GitLabIssueProvider.ts";
import * as JiraIssueProvider from "./JiraIssueProvider.ts";
import { fromIssueProviders, IssueProviderRegistry } from "./IssueProvider.ts";

/**
 * The supported issue providers (GitHub, GitLab, Azure DevOps Boards, Gitea /
 * Forgejo / Codeberg, and Jira Cloud). Bitbucket Cloud removed its native issue
 * tracker API in August 2026 and is reported transparently by IssueService as
 * unsupported.
 */
export const make = Effect.map(
  Effect.all(
    [
      GitHubIssueProvider.make(),
      GitLabIssueProvider.make(),
      AzureDevOpsIssueProvider.make(),
      GiteaIssueProvider.make(),
      JiraIssueProvider.make(),
    ],
    { concurrency: 1 },
  ),
  (providers) => fromIssueProviders(providers),
);

export const layer = Layer.effect(IssueProviderRegistry, make);

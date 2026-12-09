import {
  parseAzureDevOpsPullRequestUrl,
  parseGiteaPullRequestUrl,
  parsePullRequestUrl,
} from "@threadlines/shared/sourceControl";

const GITHUB_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)(?:[/?#].*)?$/i;
const GITLAB_MERGE_REQUEST_URL_PATTERN =
  /^https:\/\/[^/\s]+\/.+\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i;
const BITBUCKET_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull-requests\/(\d+)(?:[/?#].*)?$/i;
const GITEA_PULL_REQUEST_URL_PATTERN =
  /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pulls\/(\d+)(?:[/?#].*)?$/i;
const PULL_REQUEST_NUMBER_PATTERN = /^#?(\d+)$/;
const GITHUB_CLI_PR_CHECKOUT_PATTERN = /^gh\s+pr\s+checkout\s+(.+)$/i;
const GITLAB_CLI_MR_CHECKOUT_PATTERN = /^glab\s+mr\s+checkout\s+(.+)$/i;
const AZURE_DEVOPS_CLI_PR_CHECKOUT_PATTERN = /^az\s+repos\s+pr\s+checkout\s+(.+)$/i;
const TEA_CLI_PR_CHECKOUT_PATTERN = /^tea\s+(?:pr|pulls|pull)\s+checkout\s+(.+)$/i;

function parseAzureDevOpsCheckoutReference(args: string): string | null {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    if (part === "--id" || part === "-i") {
      return parts[index + 1] ?? null;
    }
    if (part.startsWith("--id=")) {
      return part.slice("--id=".length) || null;
    }
  }
  return parts.find((part) => !part.startsWith("-")) ?? null;
}

export function parsePullRequestReference(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const ghCliCheckoutMatch = GITHUB_CLI_PR_CHECKOUT_PATTERN.exec(trimmed);
  const glabCliCheckoutMatch = GITLAB_CLI_MR_CHECKOUT_PATTERN.exec(trimmed);
  const azureDevOpsCliCheckoutMatch = AZURE_DEVOPS_CLI_PR_CHECKOUT_PATTERN.exec(trimmed);
  const teaCliCheckoutMatch = TEA_CLI_PR_CHECKOUT_PATTERN.exec(trimmed);
  const normalizedInput =
    ghCliCheckoutMatch?.[1]?.trim() ??
    glabCliCheckoutMatch?.[1]?.trim() ??
    (azureDevOpsCliCheckoutMatch?.[1]
      ? parseAzureDevOpsCheckoutReference(azureDevOpsCliCheckoutMatch[1])
      : null) ??
    teaCliCheckoutMatch?.[1]?.trim() ??
    trimmed;
  if (normalizedInput.length === 0) {
    return null;
  }

  const urlMatch =
    parsePullRequestUrl(normalizedInput) !== null ||
    parseAzureDevOpsPullRequestUrl(normalizedInput) !== null ||
    parseGiteaPullRequestUrl(normalizedInput) !== null ||
    GITHUB_PULL_REQUEST_URL_PATTERN.test(normalizedInput) ||
    GITLAB_MERGE_REQUEST_URL_PATTERN.test(normalizedInput) ||
    BITBUCKET_PULL_REQUEST_URL_PATTERN.test(normalizedInput) ||
    GITEA_PULL_REQUEST_URL_PATTERN.test(normalizedInput);
  // Every pattern requires a number, so a match is already a whole reference.
  if (urlMatch) {
    return normalizedInput;
  }

  const numberMatch = PULL_REQUEST_NUMBER_PATTERN.exec(normalizedInput);
  if (numberMatch?.[1]) {
    return numberMatch[1];
  }

  return null;
}

import { describe, expect, it } from "vite-plus/test";

import {
  buildAzureDevOpsOrganizationUrl,
  buildGitHubDeviceVerificationUrl,
  canAttemptPullRequestManage,
  canAttemptPullRequestWrite,
  canonicalAzureDevOpsRepositoryScope,
  canonicalHostFromUrl,
  canonicalSourceControlHost,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  detectSourceControlProviderFromRemoteUrl,
  extractTrailingCoAuthorTrailers,
  findAzureDevOpsPullRequestUrls,
  findBitbucketPullRequestUrls,
  findChangeRequestUrls,
  findGiteaPullRequestUrls,
  findGitLabMergeRequestUrls,
  findPullRequestUrls,
  getChangeRequestTerminologyForKind,
  giteaDisplayNameForHost,
  giteaHostOpenLabel,
  hasConfirmedPullRequestWriteAccess,
  isGitHubCloudHost,
  isValidAzureDevOpsAccountUsername,
  isValidSourceControlAccountLogin,
  normalizeAzureDevOpsDeviceVerificationUrl,
  normalizeAzureDevOpsOrganization,
  normalizeSourceControlAuthHost,
  parseAzureDevOpsPullRequestUrl,
  parseAzureDevOpsPullRequestUrlRepository,
  parseBitbucketPullRequestUrl,
  parseChangeRequestUrl,
  parseGiteaPullRequestUrl,
  parseGitLabMergeRequestUrl,
  parsePullRequestUrl,
  pullRequestIdentityKey,
  repositoryHostOf,
  resolveChangeRequestPresentation,
  resolvePullRequestWriteAccess,
  resolveRemoteCloneProtocol,
  stripAiCoAuthorTrailers,
  toChangeRequestProviderKind,
} from "./sourceControl.ts";

describe("source control presentation", () => {
  it("uses merge request terminology for GitLab", () => {
    expect(getChangeRequestTerminologyForKind("gitlab")).toEqual({
      shortLabel: "MR",
      singular: "merge request",
    });
  });

  it("uses pull request terminology for GitHub-compatible providers", () => {
    expect(getChangeRequestTerminologyForKind("github")).toEqual({
      shortLabel: "PR",
      singular: "pull request",
    });
    expect(getChangeRequestTerminologyForKind("azure-devops")).toEqual({
      shortLabel: "PR",
      singular: "pull request",
    });
    expect(getChangeRequestTerminologyForKind("bitbucket")).toEqual({
      shortLabel: "PR",
      singular: "pull request",
    });
  });

  it("falls back to generic change request copy for unknown providers", () => {
    expect(
      resolveChangeRequestPresentation({ kind: "unknown", name: "forge", baseUrl: "" }),
    ).toEqual(
      expect.objectContaining({
        shortName: "change request",
        longName: "change request",
      }),
    );
  });
});

describe("detectSourceControlProviderFromRemoteUrl", () => {
  it("detects common source control hosts", () => {
    expect(detectSourceControlProviderFromRemoteUrl("git@github.com:owner/repo.git")?.kind).toBe(
      "github",
    );
    expect(
      detectSourceControlProviderFromRemoteUrl("https://gitlab.com/group/repo.git")?.kind,
    ).toBe("gitlab");
    expect(
      detectSourceControlProviderFromRemoteUrl("https://dev.azure.com/org/project/_git/repo")?.kind,
    ).toBe("azure-devops");
    expect(
      detectSourceControlProviderFromRemoteUrl("git@ssh.dev.azure.com:v3/org/project/repo"),
    ).toEqual({
      kind: "azure-devops",
      name: "Azure DevOps",
      baseUrl: "https://dev.azure.com",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("ssh://git@ssh.dev.azure.com/v3/org/project/repo"),
    ).toEqual({
      kind: "azure-devops",
      name: "Azure DevOps",
      baseUrl: "https://dev.azure.com",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("acme@vs-ssh.visualstudio.com:v3/acme/project/repo"),
    ).toEqual({
      kind: "azure-devops",
      name: "Azure DevOps",
      baseUrl: "https://dev.azure.com",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("git@bitbucket.org:workspace/repo.git"),
    ).toEqual({
      kind: "bitbucket",
      name: "Bitbucket",
      baseUrl: "https://bitbucket.org",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("ssh://git@altssh.bitbucket.org:443/team/app.git"),
    ).toEqual({
      kind: "bitbucket",
      name: "Bitbucket",
      baseUrl: "https://bitbucket.org",
    });
  });

  it("does not route self-hosted Bitbucket domains to Bitbucket Cloud", () => {
    expect(
      detectSourceControlProviderFromRemoteUrl("git@bitbucket.corp.internal:team/app.git"),
    ).toEqual({
      kind: "unknown",
      name: "bitbucket.corp.internal",
      baseUrl: "https://bitbucket.corp.internal",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl(
        "https://my-bitbucket.example.test/scm/proj/repo.git",
      ),
    ).toEqual({
      kind: "unknown",
      name: "my-bitbucket.example.test",
      baseUrl: "https://my-bitbucket.example.test",
    });
  });

  it("preserves ports while classifying by hostname", () => {
    expect(
      detectSourceControlProviderFromRemoteUrl("https://gitlab.com:8443/group/repo.git"),
    ).toEqual({
      kind: "gitlab",
      name: "GitLab",
      baseUrl: "https://gitlab.com:8443",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl(
        "https://self-hosted.example.test:8443/group/repo.git",
      ),
    ).toEqual({
      kind: "unknown",
      name: "self-hosted.example.test:8443",
      baseUrl: "https://self-hosted.example.test:8443",
    });
  });

  it("drops SSH and git transport ports from web base URLs", () => {
    expect(
      detectSourceControlProviderFromRemoteUrl("ssh://git@forge.example:2222/team/app.git"),
    ).toEqual({
      kind: "unknown",
      name: "forge.example",
      baseUrl: "https://forge.example",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("ssh://git@github.acme.internal:2222/team/app.git"),
    ).toEqual({
      kind: "github",
      name: "GitHub Self-Hosted",
      baseUrl: "https://github.acme.internal",
    });
  });
});

describe("host identity helpers", () => {
  it("normalizes host aliases and resolves RepositoryIdentity hosts safely", () => {
    expect(defaultSourceControlHost("github")).toBe("github.com");
    expect(defaultSourceControlHost("azure-devops")).toBe("dev.azure.com");
    expect(canonicalSourceControlHost("SSH.DEV.AZURE.COM")).toBe("dev.azure.com");
    expect(canonicalSourceControlHost("acme.visualstudio.com")).toBe("dev.azure.com");
    expect(canonicalSourceControlHost("altssh.bitbucket.org")).toBe("bitbucket.org");
    expect(canonicalSourceControlHost("https://GitHub.Acme.Internal:8443/acme/app")).toBe(
      "github.acme.internal:8443",
    );
    expect(canonicalHostFromUrl("ssh://git@git.corp.internal:2222/acme/app.git")).toBe(
      "git.corp.internal",
    );

    expect(
      repositoryHostOf({
        canonicalKey: "github.acme.internal/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.acme.internal:acme/app.git",
        },
        rootPath: "/repo",
        provider: "github",
        host: "github.acme.internal",
      }),
    ).toBe("github.acme.internal");
    expect(
      repositoryHostOf({
        canonicalKey: "github:acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://example.com/acme/app.git",
        },
        rootPath: "/repo",
        provider: "github",
      }),
    ).toBe("github.com");
  });

  it("qualifies Azure DevOps repositories and reconciles legacy bare names from URLs", () => {
    expect(
      changeRequestRepositoryName({
        canonicalKey: "dev.azure.com/orga/proj1/_git/tools",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://dev.azure.com/orgA/proj1/_git/tools",
        },
        rootPath: "/repo",
        provider: "azure-devops",
        displayName: "orgA/proj1/_git/tools",
        name: "tools",
      }),
    ).toBe("orgA/proj1/tools");
    expect(
      changeRequestRepositoryName({
        canonicalKey: "orga.visualstudio.com/proj1/_git/tools",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://orgA.visualstudio.com/proj1/_git/tools",
        },
        rootPath: "/repo",
        provider: "azure-devops",
        displayName: "proj1/_git/tools",
        name: "tools",
      }),
    ).toBe("orga/proj1/tools");

    expect(
      parseAzureDevOpsPullRequestUrlRepository(
        "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/42",
      ),
    ).toBe("orgA/proj1/tools");
    expect(
      parseAzureDevOpsPullRequestUrlRepository(
        "https://orgA.visualstudio.com/proj1/_git/tools/pullrequest/42",
      ),
    ).toBe("orga/proj1/tools");

    expect(
      pullRequestIdentityKey({
        url: "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/42",
        repository: "tools",
        number: 42,
      }),
    ).toBe("dev.azure.com/orga/proj1/tools#42");
    expect(
      pullRequestIdentityKey({
        url: "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/42",
        repository: "tools",
        number: 42,
      }),
    ).toBe("dev.azure.com/orgb/proj2/tools#42");
    expect(
      pullRequestIdentityKey({
        url: "https://github.acme.internal/acme/app/pull/42",
        repository: "acme/app",
        number: 42,
        host: "github.acme.internal",
      }),
    ).toBe("github.acme.internal/acme/app#42");
  });
});

describe("parsePullRequestUrl", () => {
  it("names the host, repository, and number a GitHub or GHES address points at", () => {
    expect(parsePullRequestUrl("https://github.com/Threadlines/threadlines/pull/234")).toEqual({
      host: "github.com",
      repository: "Threadlines/threadlines",
      number: 234,
    });
    expect(parsePullRequestUrl("https://github.acme.internal/acme/app/pull/42/files")).toEqual({
      host: "github.acme.internal",
      repository: "acme/app",
      number: 42,
    });
    expect(parsePullRequestUrl("https://git.corp.internal/acme/app/pull/42")).toBeNull();
    expect(
      parsePullRequestUrl("https://git.corp.internal/acme/app/pull/42", {
        allowedHosts: new Set(["git.corp.internal"]),
      }),
    ).toEqual({
      host: "git.corp.internal",
      repository: "acme/app",
      number: 42,
    });
  });

  it("resolves a link into one part of the same pull request", () => {
    expect(
      parsePullRequestUrl("https://github.com/Threadlines/threadlines/pull/234/files"),
    ).toEqual({ host: "github.com", repository: "Threadlines/threadlines", number: 234 });
  });

  it("names nothing for the hosts whose rows nothing here lists by repository", () => {
    expect(parsePullRequestUrl("https://gitlab.com/group/project/-/merge_requests/42")).toBeNull();
    expect(
      parsePullRequestUrl("https://dev.azure.com/acme/project/_git/t3code/pullrequest/42"),
    ).toBeNull();
  });

  it("names nothing for a GitHub address that is not a pull request", () => {
    expect(parsePullRequestUrl("https://github.com/Threadlines/threadlines/issues/234")).toBeNull();
  });
});

describe("pull request write access helpers", () => {
  it("distinguishes confirmed, denied, and unknown write access while supporting legacy payloads", () => {
    const allowed = { canWrite: true, writeAccess: "allowed" as const, canManage: true };
    const denied = { canWrite: false, writeAccess: "denied" as const, canManage: false };
    const deniedAuthor = { canWrite: false, writeAccess: "denied" as const, canManage: true };
    const unknown = { canWrite: false, writeAccess: "unknown" as const, canManage: false };
    const legacyAllowed = { canWrite: true, canManage: true };
    const legacyDenied = { canWrite: false, canManage: false };

    expect(resolvePullRequestWriteAccess(allowed)).toBe("allowed");
    expect(resolvePullRequestWriteAccess(denied)).toBe("denied");
    expect(resolvePullRequestWriteAccess(unknown)).toBe("unknown");
    expect(resolvePullRequestWriteAccess(legacyAllowed)).toBe("allowed");
    expect(resolvePullRequestWriteAccess(legacyDenied)).toBe("denied");

    expect(hasConfirmedPullRequestWriteAccess(allowed)).toBe(true);
    expect(hasConfirmedPullRequestWriteAccess(unknown)).toBe(false);
    expect(hasConfirmedPullRequestWriteAccess(denied)).toBe(false);

    expect(canAttemptPullRequestWrite(allowed)).toBe(true);
    expect(canAttemptPullRequestWrite(unknown)).toBe(true);
    expect(canAttemptPullRequestWrite(denied)).toBe(false);

    expect(canAttemptPullRequestManage(denied)).toBe(false);
    expect(canAttemptPullRequestManage(deniedAuthor)).toBe(true);
    expect(canAttemptPullRequestManage(unknown)).toBe(true);
  });
});

describe("findPullRequestUrls", () => {
  it("finds each pull request a message links to once per host, bare or as a markdown link", () => {
    const text = [
      "Done. The new PR is [#294](https://github.com/Threadlines/threadlines/pull/294).",
      "It builds on https://github.com/threadlines/Threadlines/pull/292/files, and",
      "(https://github.com/Threadlines/threadlines/pull/294) again, plus",
      "https://github.acme.internal/Threadlines/threadlines/pull/294 and",
      "https://git.corp.internal/acme/app/pull/9, not issue",
      "https://github.com/Threadlines/threadlines/issues/12.",
    ].join("\n");
    expect(findPullRequestUrls(text, { allowedHosts: new Set(["git.corp.internal"]) })).toEqual([
      { host: "github.com", repository: "Threadlines/threadlines", number: 294 },
      { host: "github.com", repository: "threadlines/Threadlines", number: 292 },
      { host: "github.acme.internal", repository: "Threadlines/threadlines", number: 294 },
      { host: "git.corp.internal", repository: "acme/app", number: 9 },
    ]);
  });
});

describe("parseGitLabMergeRequestUrl and findGitLabMergeRequestUrls", () => {
  it("parses nested subgroup, legacy, tab-suffixed, and self-hosted GitLab MR URLs", () => {
    expect(
      parseGitLabMergeRequestUrl("https://gitlab.com/acme/platform/api/-/merge_requests/42/diffs"),
    ).toEqual({
      host: "gitlab.com",
      repository: "acme/platform/api",
      number: 42,
    });
    expect(
      parseGitLabMergeRequestUrl("https://gitlab.acme.internal/team/app/merge_requests/7"),
    ).toEqual({
      host: "gitlab.acme.internal",
      repository: "team/app",
      number: 7,
    });
    expect(
      parseGitLabMergeRequestUrl("https://code.corp.internal/acme/app/-/merge_requests/9"),
    ).toBeNull();
    expect(
      parseGitLabMergeRequestUrl("https://code.corp.internal/acme/app/-/merge_requests/9", {
        allowedHosts: new Set(["code.corp.internal"]),
      }),
    ).toEqual({
      host: "code.corp.internal",
      repository: "acme/app",
      number: 9,
    });
    expect(parseGitLabMergeRequestUrl("https://github.com/acme/app/pull/42")).toBeNull();
    expect(
      parseGitLabMergeRequestUrl("https://gitlab.com/acme/../app/-/merge_requests/42"),
    ).toBeNull();
  });

  it("extracts deduplicated GitLab MR URLs and supports provider-aware parsing", () => {
    const text = [
      "Opened [!12](https://gitlab.com/acme/sub/app/-/merge_requests/12) and",
      "check https://gitlab.com/Acme/Sub/App/-/merge_requests/12/pipelines plus",
      "https://code.corp.internal/org/repo/-/merge_requests/3 and",
      "https://github.com/acme/app/pull/5.",
    ].join("\n");
    expect(
      findGitLabMergeRequestUrls(text, { allowedHosts: new Set(["code.corp.internal"]) }),
    ).toEqual([
      { host: "gitlab.com", repository: "acme/sub/app", number: 12 },
      { host: "code.corp.internal", repository: "org/repo", number: 3 },
    ]);
    expect(
      parseChangeRequestUrl("https://gitlab.com/acme/sub/app/-/merge_requests/12", {
        provider: "gitlab",
      }),
    ).toEqual({
      provider: "gitlab",
      host: "gitlab.com",
      repository: "acme/sub/app",
      number: 12,
    });
    expect(findChangeRequestUrls(text, { allowedHosts: new Set(["code.corp.internal"]) })).toEqual([
      { provider: "github", host: "github.com", repository: "acme/app", number: 5 },
      { provider: "gitlab", host: "gitlab.com", repository: "acme/sub/app", number: 12 },
      { provider: "gitlab", host: "code.corp.internal", repository: "org/repo", number: 3 },
    ]);
  });
});

describe("parseBitbucketPullRequestUrl and findBitbucketPullRequestUrls", () => {
  it("parses Bitbucket Cloud PR URLs with subpaths and rejects arbitrary bitbucket hosts or invalid paths", () => {
    expect(
      parseBitbucketPullRequestUrl("https://bitbucket.org/acme/widgets/pull-requests/42/diff"),
    ).toEqual({
      host: "bitbucket.org",
      repository: "acme/widgets",
      number: 42,
    });
    expect(
      parseBitbucketPullRequestUrl("https://altssh.bitbucket.org/acme/widgets/pull-requests/7"),
    ).toEqual({
      host: "bitbucket.org",
      repository: "acme/widgets",
      number: 7,
    });
    expect(
      parseBitbucketPullRequestUrl("https://bitbucket.acme.internal/acme/widgets/pull-requests/9"),
    ).toBeNull();
    expect(
      parseBitbucketPullRequestUrl("https://bitbucket.acme.internal/acme/widgets/pull-requests/9", {
        allowedHosts: new Set(["bitbucket.acme.internal"]),
      }),
    ).toEqual({
      host: "bitbucket.acme.internal",
      repository: "acme/widgets",
      number: 9,
    });
    expect(
      parseBitbucketPullRequestUrl("https://bitbucket.org/acme/../pull-requests/42"),
    ).toBeNull();
    expect(
      parseBitbucketPullRequestUrl("https://bitbucket.org/acme/sub/widgets/pull-requests/42"),
    ).toBeNull();
  });

  it("extracts deduplicated Bitbucket PR URLs and wires parseChangeRequestUrl and findChangeRequestUrls", () => {
    const text = [
      "Opened [#18](https://bitbucket.org/Acme/Widgets/pull-requests/18).",
      "See https://bitbucket.org/acme/widgets/pull-requests/18/commits and",
      "https://bitbucket.org/acme/widgets/pull-requests/19/diff plus",
      "https://github.com/acme/widgets/pull/5.",
    ].join("\n");
    expect(findBitbucketPullRequestUrls(text)).toEqual([
      { host: "bitbucket.org", repository: "Acme/Widgets", number: 18 },
      { host: "bitbucket.org", repository: "acme/widgets", number: 19 },
    ]);
    expect(
      parseChangeRequestUrl("https://bitbucket.org/acme/widgets/pull-requests/18/diff", {
        provider: "bitbucket",
      }),
    ).toEqual({
      provider: "bitbucket",
      host: "bitbucket.org",
      repository: "acme/widgets",
      number: 18,
    });
    expect(findChangeRequestUrls(text)).toEqual([
      { provider: "github", host: "github.com", repository: "acme/widgets", number: 5 },
      { provider: "bitbucket", host: "bitbucket.org", repository: "Acme/Widgets", number: 18 },
      { provider: "bitbucket", host: "bitbucket.org", repository: "acme/widgets", number: 19 },
    ]);
  });
});

describe("resolveRemoteCloneProtocol", () => {
  it("applies explicit override, configured setting, provider CLI default, then ssh fallback", () => {
    expect(
      resolveRemoteCloneProtocol({
        explicitProtocol: "https",
        configuredProtocol: "ssh",
        providerPreferredProtocol: "ssh",
      }),
    ).toBe("https");
    expect(
      resolveRemoteCloneProtocol({
        configuredProtocol: "https",
        providerPreferredProtocol: "ssh",
      }),
    ).toBe("https");
    expect(
      resolveRemoteCloneProtocol({
        configuredProtocol: "auto",
        providerPreferredProtocol: "https",
      }),
    ).toBe("https");
    expect(
      resolveRemoteCloneProtocol({
        configuredProtocol: "auto",
        providerPreferredProtocol: null,
      }),
    ).toBe("ssh");
    expect(
      resolveRemoteCloneProtocol({
        configuredProtocol: "auto",
        providerPreferredProtocol: null,
        fallbackProtocol: "https",
      }),
    ).toBe("https");
  });
});

describe("stripAiCoAuthorTrailers", () => {
  it("removes recognized AI co-author trailers while preserving human co-authors", () => {
    const input = [
      "Implement feature",
      "",
      "Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>",
      "Co-Authored-By: Claude Monet <claude@museum.org>",
      "Co-Authored-By: Codex <codex@openai.com>",
      "Co-Authored-By: 12345+copilot-swe-agent[bot]@users.noreply.github.com <12345+copilot-swe-agent[bot]@users.noreply.github.com>",
      "Co-Authored-By: Gemini Code Assist <noreply@google.com>",
      "Co-Authored-By: Alice <alice@example.com>",
    ].join("\n");

    expect(stripAiCoAuthorTrailers(input)).toEqual({
      text: [
        "Implement feature",
        "",
        "Co-Authored-By: Claude Monet <claude@museum.org>",
        "Co-Authored-By: Alice <alice@example.com>",
      ].join("\n"),
      stripped: true,
    });
  });

  it("returns stripped false and leaves text untouched when no AI trailers are present", () => {
    const input = "Regular body\n\nCo-Authored-By: Bob <bob@example.com>\n";
    expect(stripAiCoAuthorTrailers(input)).toEqual({
      text: input,
      stripped: false,
    });
  });

  it("preserves AI co-author examples inside markdown fenced code blocks", () => {
    const input = [
      "Document how trailers work:",
      "```text",
      "Co-Authored-By: Codex <codex@openai.com>",
      "```",
    ].join("\n");
    expect(stripAiCoAuthorTrailers(input)).toEqual({
      text: input,
      stripped: false,
    });
  });

  it("handles malformed co-author lines and long whitespace runs linearly", () => {
    const longTabs = `Co-Authored-By:${"\t".repeat(10_000)}x`;
    const longTabsBadEmail = `Co-Authored-By:${"\t".repeat(10_000)}<bad email>`;
    const emptyEmail = "Co-Authored-By: Codex <>";
    const extraAngle = "Co-Authored-By: Codex <codex@openai.com><extra>";
    const emptyName = "Co-Authored-By: <codex@openai.com>";

    expect(stripAiCoAuthorTrailers(longTabs)).toEqual({ text: longTabs, stripped: false });
    expect(stripAiCoAuthorTrailers(longTabsBadEmail)).toEqual({
      text: longTabsBadEmail,
      stripped: false,
    });
    expect(stripAiCoAuthorTrailers(emptyEmail)).toEqual({ text: emptyEmail, stripped: false });
    expect(stripAiCoAuthorTrailers(extraAngle)).toEqual({ text: extraAngle, stripped: false });
    expect(stripAiCoAuthorTrailers(`Summary\n\n${emptyName}`)).toEqual({
      text: "Summary",
      stripped: true,
    });

    expect(extractTrailingCoAuthorTrailers(longTabs)).toEqual({ body: longTabs, trailers: [] });
    expect(
      extractTrailingCoAuthorTrailers(
        "Body text\n\n  Co-Authored-By: Alice <alice@example.com>  \nCo-Authored-By: Bob <bob@example.com>\n",
      ),
    ).toEqual({
      body: "Body text",
      trailers: [
        "Co-Authored-By: Alice <alice@example.com>",
        "Co-Authored-By: Bob <bob@example.com>",
      ],
    });
  });
});

describe("source control host auth validation", () => {
  it("normalizes bare hostnames and https URLs while rejecting unsafe inputs", () => {
    expect(normalizeSourceControlAuthHost("github.com")).toBe("github.com");
    expect(normalizeSourceControlAuthHost("  HTTPS://GitHub.Acme.Internal/  ")).toBe(
      "github.acme.internal",
    );
    expect(normalizeSourceControlAuthHost("https://gitlab.acme.internal:443/")).toBe(
      "gitlab.acme.internal",
    );
    expect(normalizeSourceControlAuthHost("gitlab.acme.internal:8443")).toBe(
      "gitlab.acme.internal:8443",
    );
    expect(normalizeSourceControlAuthHost("localhost:8443")).toBe("localhost:8443");
    expect(normalizeSourceControlAuthHost("10.0.0.5")).toBe("10.0.0.5");

    // Rejects http, flag injection, paths, userinfo, query, and Windows shell metacharacters.
    expect(normalizeSourceControlAuthHost("")).toBeNull();
    expect(normalizeSourceControlAuthHost("http://github.acme.internal")).toBeNull();
    expect(normalizeSourceControlAuthHost("--hostname")).toBeNull();
    expect(normalizeSourceControlAuthHost("-evil.example")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.acme.internal/path")).toBeNull();
    expect(normalizeSourceControlAuthHost("user@github.acme.internal")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.acme.internal?foo=1")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.acme.internal#frag")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.com %PATH%")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.com!test")).toBeNull();
    expect(normalizeSourceControlAuthHost("github.com&calc")).toBeNull();
    expect(normalizeSourceControlAuthHost("999.0.0.1")).toBeNull();
  });

  it("validates account logins against safe non-shell grammar", () => {
    expect(isValidSourceControlAccountLogin("octocat")).toBe(true);
    expect(isValidSourceControlAccountLogin("jane.doe-1_2")).toBe(true);
    expect(isValidSourceControlAccountLogin("-flag")).toBe(false);
    expect(isValidSourceControlAccountLogin("%USERNAME%")).toBe(false);
    expect(isValidSourceControlAccountLogin("user!bang")).toBe(false);
    expect(isValidSourceControlAccountLogin("user name")).toBe(false);
    expect(isValidSourceControlAccountLogin("user\nname")).toBe(false);
  });

  it("classifies GitHub cloud hosts and builds exact device URLs", () => {
    expect(isGitHubCloudHost("github.com")).toBe(true);
    expect(isGitHubCloudHost("acme.ghe.com")).toBe(true);
    expect(isGitHubCloudHost("github.localhost")).toBe(true);
    expect(isGitHubCloudHost("github.acme.internal")).toBe(false);
    expect(buildGitHubDeviceVerificationUrl("github.acme.internal")).toBe(
      "https://github.acme.internal/login/device",
    );
    expect(buildGitHubDeviceVerificationUrl("http://github.acme.internal")).toBeNull();
  });
});

describe("Azure DevOps pull request URL parsing and canonical identity", () => {
  it("parses modern, legacy visualstudio.com, and default-project short Azure DevOps PR URLs", () => {
    const parsedModern = parseAzureDevOpsPullRequestUrl(
      "https://dev.azure.com/Acme/My%20Platform/_git/tools/pullrequest/42?_a=files#comment-1",
    );
    expect(parsedModern).toEqual({
      host: "dev.azure.com",
      repository: "Acme/My%20Platform/tools",
      number: 42,
    });

    const parsedShort = parseAzureDevOpsPullRequestUrl(
      "https://dev.azure.com/Acme/_git/Platform/pullrequest/42",
    );
    expect(parsedShort).toEqual({
      host: "dev.azure.com",
      repository: "Acme/Platform/Platform",
      number: 42,
    });

    const parsedLegacy = parseAzureDevOpsPullRequestUrl(
      "https://acme.visualstudio.com/My%20Platform/_git/tools/pullrequest/42",
    );
    expect(parsedLegacy).toEqual({
      host: "dev.azure.com",
      repository: "acme/My%20Platform/tools",
      number: 42,
    });

    const parsedLegacyShort = parseAzureDevOpsPullRequestUrl(
      "https://acme.visualstudio.com/_git/Platform/pullrequest/42",
    );
    expect(parsedLegacyShort).toEqual({
      host: "dev.azure.com",
      repository: "acme/Platform/Platform",
      number: 42,
    });

    expect(
      parseAzureDevOpsPullRequestUrl(
        "https://ssh.dev.azure.com/acme/Platform/_git/tools/pullrequest/42",
      ),
    ).toBeNull();
    expect(
      parseAzureDevOpsPullRequestUrl(
        "https://vs-ssh.visualstudio.com/Platform/_git/tools/pullrequest/42",
      ),
    ).toBeNull();
    expect(
      parseAzureDevOpsPullRequestUrl(
        "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/0",
      ),
    ).toBeNull();
  });

  it("canonicalizes Azure DevOps identity keys across dev.azure.com, visualstudio.com, and default-project URLs", () => {
    const modernUrl = "https://dev.azure.com/Acme/Platform/_git/Platform/pullrequest/7";
    const legacyUrl = "https://acme.visualstudio.com/_git/Platform/pullrequest/7";
    const modern = parseChangeRequestUrl(modernUrl);
    const legacy = parseChangeRequestUrl(legacyUrl);
    expect(modern).toMatchObject({ provider: "azure-devops", host: "dev.azure.com", number: 7 });
    expect(legacy).toMatchObject({ provider: "azure-devops", host: "dev.azure.com", number: 7 });
    expect(
      pullRequestIdentityKey({
        url: modernUrl,
        host: modern?.host,
        repository: modern!.repository,
        number: 7,
      }),
    ).toBe(
      pullRequestIdentityKey({
        url: legacyUrl,
        host: legacy?.host,
        repository: legacy!.repository,
        number: 7,
      }),
    );

    expect(
      canonicalAzureDevOpsRepositoryScope("acme.visualstudio.com/My%20Platform/_git/tools"),
    ).toBe("dev.azure.com/acme/my%20platform/tools");
    expect(canonicalAzureDevOpsRepositoryScope("dev.azure.com/Acme/My Platform/_git/Tools")).toBe(
      "dev.azure.com/acme/my%20platform/tools",
    );
    expect(canonicalAzureDevOpsRepositoryScope("dev.azure.com/Acme/_git/Platform")).toBe(
      "dev.azure.com/acme/platform/platform",
    );
  });

  it("finds and deduplicates Azure DevOps PR URLs in prose alongside other providers", () => {
    const text = [
      "Opened https://dev.azure.com/acme/Platform/_git/tools/pullrequest/12?_a=overview.",
      "Legacy alias: https://acme.visualstudio.com/Platform/_git/tools/pullrequest/12)",
      "Short link: https://dev.azure.com/acme/_git/Platform/pullrequest/19,",
      "GitHub ref: https://github.com/acme/tools/pull/5.",
    ].join("\n");

    expect(findAzureDevOpsPullRequestUrls(text)).toEqual([
      {
        host: "dev.azure.com",
        repository: "acme/Platform/tools",
        number: 12,
      },
      {
        host: "dev.azure.com",
        repository: "acme/Platform/Platform",
        number: 19,
      },
    ]);

    expect(findChangeRequestUrls(text).map((item) => [item.provider, item.number])).toEqual([
      ["github", 5],
      ["azure-devops", 12],
      ["azure-devops", 19],
    ]);
  });
});

describe("Gitea, Forgejo, and Codeberg support", () => {
  it("detects Codeberg, Forgejo, and Gitea remotes and leaves default host unset", () => {
    expect(defaultSourceControlHost("gitea")).toBeNull();
    expect(
      detectSourceControlProviderFromRemoteUrl("https://codeberg.org/alice/widget.git"),
    ).toEqual({
      kind: "gitea",
      name: "Codeberg",
      baseUrl: "https://codeberg.org",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("git@forgejo.example.org:team/service.git"),
    ).toEqual({
      kind: "gitea",
      name: "Forgejo",
      baseUrl: "https://forgejo.example.org",
    });
    expect(
      detectSourceControlProviderFromRemoteUrl("https://gitea.corp.internal:8443/team/app.git"),
    ).toEqual({
      kind: "gitea",
      name: "Gitea",
      baseUrl: "https://gitea.corp.internal:8443",
    });
  });

  it("parses and finds Gitea/Forgejo PR URLs with exact HTTPS authority matching", () => {
    expect(parseGiteaPullRequestUrl("https://codeberg.org/alice/widget/pulls/14/files")).toEqual({
      host: "codeberg.org",
      repository: "alice/widget",
      number: 14,
    });
    expect(parseGiteaPullRequestUrl("https://git.corp.internal:8443/team/app/pulls/9")).toBeNull();
    expect(
      parseGiteaPullRequestUrl("https://git.corp.internal:8443/team/app/pulls/9", {
        allowedHosts: new Set(["git.corp.internal"]),
      }),
    ).toBeNull();
    expect(
      parseGiteaPullRequestUrl("https://gitea.corp:9443/team/app/pulls/9", {
        allowedHosts: new Set(["gitea.corp:8443"]),
      }),
    ).toBeNull();
    expect(parseGiteaPullRequestUrl("https://codeberg.org:9443/alice/widget/pulls/14")).toBeNull();
    expect(
      parseGiteaPullRequestUrl("https://git.corp.internal:8443/team/app/pulls/9", {
        allowedHosts: new Set(["git.corp.internal:8443"]),
      }),
    ).toEqual({
      host: "git.corp.internal:8443",
      repository: "team/app",
      number: 9,
    });
    expect(toChangeRequestProviderKind("gitea")).toBe("gitea");
    expect(
      changeRequestRepositoryName({
        provider: "gitea",
        host: "git.corp.internal:8443",
        canonicalKey: "git.corp.internal:8443/team/app",
        owner: "team",
        name: "app",
        displayName: "team/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://git.corp.internal:8443/team/app.git",
        },
      }),
    ).toBe("team/app");
    expect(parseChangeRequestUrl("https://forgejo.example.org/team/app/pulls/22")).toEqual({
      provider: "gitea",
      host: "forgejo.example.org",
      repository: "team/app",
      number: 22,
    });

    const prose = [
      "See https://codeberg.org/alice/widget/pulls/14 and https://codeberg.org/alice/widget/pulls/14/commits.",
      "Custom: https://git.corp.internal:8443/team/app/pulls/9.",
    ].join("\n");
    expect(
      findGiteaPullRequestUrls(prose, { allowedHosts: new Set(["git.corp.internal:8443"]) }),
    ).toEqual([
      { host: "codeberg.org", repository: "alice/widget", number: 14 },
      { host: "git.corp.internal:8443", repository: "team/app", number: 9 },
    ]);
    expect(
      findChangeRequestUrls(prose, {
        allowedHosts: new Set(["git.corp.internal:8443"]),
      }).map((entry) => [entry.provider, entry.host, entry.number]),
    ).toEqual([
      ["gitea", "codeberg.org", 14],
      ["gitea", "git.corp.internal:8443", 9],
    ]);
  });

  it("normalizes Azure DevOps organizations, device-login URLs, and Entra usernames safely", () => {
    expect(normalizeAzureDevOpsOrganization("contoso")).toBe("contoso");
    expect(normalizeAzureDevOpsOrganization("https://dev.azure.com/contoso/")).toBe("contoso");
    expect(normalizeAzureDevOpsOrganization("dev.azure.com/my-org_1")).toBe("my-org_1");
    expect(normalizeAzureDevOpsOrganization("https://contoso.visualstudio.com/")).toBe("contoso");
    expect(buildAzureDevOpsOrganizationUrl("https://contoso.visualstudio.com")).toBe(
      "https://dev.azure.com/contoso",
    );

    expect(normalizeAzureDevOpsOrganization("http://dev.azure.com/contoso")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("https://dev.azure.com/contoso/project")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("https://dev.azure.com:8443/contoso")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("https://vs-ssh.visualstudio.com")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("https://app.vssps.visualstudio.com")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("https://evil.example/contoso")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("--organization")).toBeNull();
    expect(normalizeAzureDevOpsOrganization("contoso?foo=1")).toBeNull();

    expect(normalizeAzureDevOpsDeviceVerificationUrl("https://microsoft.com/devicelogin")).toBe(
      "https://microsoft.com/devicelogin",
    );
    expect(
      normalizeAzureDevOpsDeviceVerificationUrl("https://www.microsoft.com/devicelogin/"),
    ).toBe("https://microsoft.com/devicelogin");
    expect(
      normalizeAzureDevOpsDeviceVerificationUrl("https://microsoft.com/deviceloginchina"),
    ).toBe("https://microsoft.com/deviceloginchina");
    expect(
      normalizeAzureDevOpsDeviceVerificationUrl("https://microsoft.com/devicelogin?x=1"),
    ).toBeNull();
    expect(
      normalizeAzureDevOpsDeviceVerificationUrl("https://evil.microsoft.com/devicelogin"),
    ).toBeNull();

    expect(isValidAzureDevOpsAccountUsername("alice@contoso.com")).toBe(true);
    expect(isValidAzureDevOpsAccountUsername("alice_ext#EXT#@contoso.onmicrosoft.com")).toBe(true);
    expect(isValidAzureDevOpsAccountUsername("--all")).toBe(false);
    expect(isValidAzureDevOpsAccountUsername("alice@contoso.com & calc")).toBe(false);
    expect(isValidAzureDevOpsAccountUsername("alice%PATH%@contoso.com")).toBe(false);
  });

  it("formats Gitea, Forgejo, Codeberg, and custom-host display labels", () => {
    expect(giteaDisplayNameForHost("codeberg.org")).toBe("Codeberg");
    expect(giteaDisplayNameForHost("forgejo.company.internal:8443")).toBe("Forgejo");
    expect(giteaDisplayNameForHost("git.corp.internal:8443")).toBe("Gitea");

    expect(giteaHostOpenLabel("codeberg.org")).toBe("Codeberg");
    expect(giteaHostOpenLabel("forgejo.company.internal:8443")).toBe("Forgejo");
    expect(giteaHostOpenLabel("gitea.company.internal")).toBe("Gitea");
    expect(giteaHostOpenLabel("git.corp.internal:8443")).toBe("git.corp.internal:8443");
    expect(giteaHostOpenLabel(null)).toBe("Gitea");
  });
});

import { describe, expect, it } from "vite-plus/test";

import {
  canAttemptPullRequestManage,
  canAttemptPullRequestWrite,
  detectSourceControlProviderFromRemoteUrl,
  findPullRequestUrls,
  getChangeRequestTerminologyForKind,
  hasConfirmedPullRequestWriteAccess,
  parsePullRequestUrl,
  resolveChangeRequestPresentation,
  resolvePullRequestWriteAccess,
  resolveRemoteCloneProtocol,
  stripAiCoAuthorTrailers,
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
});

describe("parsePullRequestUrl", () => {
  it("names the repository and number a GitHub address points at", () => {
    expect(parsePullRequestUrl("https://github.com/Threadlines/threadlines/pull/234")).toEqual({
      repository: "Threadlines/threadlines",
      number: 234,
    });
  });

  it("resolves a link into one part of the same pull request", () => {
    expect(
      parsePullRequestUrl("https://github.com/Threadlines/threadlines/pull/234/files"),
    ).toEqual({ repository: "Threadlines/threadlines", number: 234 });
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
  it("finds each pull request a message links to once, bare or as a markdown link", () => {
    const text = [
      "Done. The new PR is [#294](https://github.com/Threadlines/threadlines/pull/294).",
      "It builds on https://github.com/threadlines/Threadlines/pull/292/files, and",
      "(https://github.com/Threadlines/threadlines/pull/294) again, not issue",
      "https://github.com/Threadlines/threadlines/issues/12.",
    ].join("\n");
    expect(findPullRequestUrls(text)).toEqual([
      { repository: "Threadlines/threadlines", number: 294 },
      { repository: "threadlines/Threadlines", number: 292 },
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
});

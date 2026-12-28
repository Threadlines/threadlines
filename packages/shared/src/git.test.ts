import type { VcsStatusRemoteResult, VcsStatusResult } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  predictNewWorktreeBaseBranch,
  applyGitStatusStreamEvent,
  buildSshRemoteUrl,
  buildTemporaryWorktreeBranchName,
  buildWorkBranchName,
  classifyGitCommitHookFailure,
  classifyGitRemoteAuthFailure,
  deriveRepositoryDirectoryName,
  parseGitRemoteEndpoint,
  formatGitErrorMessage,
  gitCommitHookFailureFromError,
  gitPushNonFastForwardFailureFromError,
  gitRemoteAuthFailureFromError,
  isGitPushNonFastForwardErrorMessage,
  isGitRepositoryMetadataCorruptionErrorMessage,
  isTemporaryWorktreeBranch,
  normalizeBranchPrefix,
  convertGitRemoteUrl,
  gitRemoteProtocol,
  normalizeGitRemoteUrl,
  parseGitTransferProgress,
  stripGitRemoteCredentials,
  parseCommitWebUrlFromRemoteUrl,
  parseGitHubRemoteSpecFromRemoteUrl,
  parseGitHubRepositoryNameWithOwnerFromRemoteUrl,
  parseRepositoryWebUrlFromRemoteUrl,
  resolveAutoFeatureBranchName,
  resolveNewWorktreeBaseBranch,
  sanitizeBranchFragment,
  validateCustomGitBinaryPath,
  validateCustomJjBinaryPath,
  validateWorktreesDirectory,
  WORKTREE_BRANCH_PREFIX,
  worktreeFolderNameForBranch,
} from "./git.ts";

describe("sanitizeBranchFragment", () => {
  it("collapses separators and trims unsafe ref-name boundaries", () => {
    expect(sanitizeBranchFragment("  ../Feature///Ship   It---Now...  ")).toBe(
      "feature/ship-it-now",
    );
    expect(sanitizeBranchFragment("'`\"")).toBe("update");
  });
});

describe("normalizeGitRemoteUrl", () => {
  it("canonicalizes equivalent GitHub remotes across protocol variants", () => {
    expect(normalizeGitRemoteUrl("git@github.com:T3Tools/T3Code.git")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("https://github.com/T3Tools/T3Code.git")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("ssh://git@github.com/T3Tools/T3Code")).toBe(
      "github.com/t3tools/t3code",
    );
  });

  it("preserves nested group paths for providers like GitLab", () => {
    expect(normalizeGitRemoteUrl("git@gitlab.com:T3Tools/platform/T3Code.git")).toBe(
      "gitlab.com/t3tools/platform/t3code",
    );
    expect(normalizeGitRemoteUrl("https://gitlab.com/T3Tools/platform/T3Code.git")).toBe(
      "gitlab.com/t3tools/platform/t3code",
    );
  });

  it("canonicalizes Azure DevOps SSH and HTTPS remotes to the same key", () => {
    expect(normalizeGitRemoteUrl("git@ssh.dev.azure.com:v3/Acme/Platform/Tools")).toBe(
      "dev.azure.com/acme/platform/_git/tools",
    );
    expect(normalizeGitRemoteUrl("ssh://git@ssh.dev.azure.com/v3/Acme/Platform/Tools")).toBe(
      "dev.azure.com/acme/platform/_git/tools",
    );
    expect(normalizeGitRemoteUrl("https://dev.azure.com/Acme/Platform/_git/Tools")).toBe(
      "dev.azure.com/acme/platform/_git/tools",
    );
    expect(normalizeGitRemoteUrl("https://dev.azure.com/Acme/_git/Tools")).toBe(
      "dev.azure.com/acme/tools/_git/tools",
    );
    expect(normalizeGitRemoteUrl("ssh://git@altssh.bitbucket.org:443/Team/App.git")).toBe(
      "bitbucket.org/team/app",
    );
  });

  it("drops explicit ports from URL-shaped remotes", () => {
    expect(normalizeGitRemoteUrl("https://gitlab.company.com:8443/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
    expect(normalizeGitRemoteUrl("ssh://git@gitlab.company.com:2222/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
  });
});

describe("remote URLs across computers", () => {
  it("keeps credentials out of the key, whatever the URL's shape", () => {
    expect(normalizeGitRemoteUrl("https://alice:tok3n@git.example.com/repo.git")).toBe(
      "git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://x-access-token:tok3n@github.com/Org/App.git")).toBe(
      "github.com/org/app",
    );
    // Any scp user, not only git@, lands on the same key as HTTPS.
    expect(normalizeGitRemoteUrl("deploy@git.example.com:team/app.git")).toBe(
      normalizeGitRemoteUrl("https://git.example.com/team/app"),
    );
  });

  it("strips secrets before a URL leaves the computer, and converts between SSH and HTTPS", () => {
    expect(stripGitRemoteCredentials("https://tok3n@github.com/org/app.git")).toBe(
      "https://github.com/org/app.git",
    );
    expect(stripGitRemoteCredentials("ssh://git:pw@host.example/org/app.git")).toBe(
      "ssh://git@host.example/org/app.git",
    );
    expect(stripGitRemoteCredentials("git@github.com:org/app.git")).toBe(
      "git@github.com:org/app.git",
    );
    // A password holding "@" leaves nothing behind.
    expect(stripGitRemoteCredentials("https://alice:one@two@example.com/org/app.git")).toBe(
      "https://example.com/org/app.git",
    );
    expect(normalizeGitRemoteUrl("https://alice:one@two@example.com/repo")).toBe(
      "example.com/repo",
    );
    // A one-part path keeps one key across protocols.
    expect(normalizeGitRemoteUrl(convertGitRemoteUrl("https://example.com/repo.git", "ssh")!)).toBe(
      normalizeGitRemoteUrl("https://example.com/repo.git"),
    );
    expect(convertGitRemoteUrl("git@github.com:org/app.git", "https")).toBe(
      "https://github.com/org/app.git",
    );
    expect(convertGitRemoteUrl("https://user:tok3n@github.com/org/app.git", "ssh")).toBe(
      "git@github.com:org/app.git",
    );
    expect(convertGitRemoteUrl("git@ssh.dev.azure.com:v3/acme/project/repo", "https")).toBe(
      "https://dev.azure.com/acme/project/_git/repo",
    );
    expect(convertGitRemoteUrl("https://dev.azure.com/acme/project/_git/repo", "ssh")).toBe(
      "git@ssh.dev.azure.com:v3/acme/project/repo",
    );
    expect(
      normalizeGitRemoteUrl(
        convertGitRemoteUrl("https://dev.azure.com/acme/project/_git/repo", "ssh")!,
      ),
    ).toBe(normalizeGitRemoteUrl("https://dev.azure.com/acme/project/_git/repo"));
    expect(
      normalizeGitRemoteUrl(convertGitRemoteUrl("https://dev.azure.com/acme/_git/tools", "ssh")!),
    ).toBe(normalizeGitRemoteUrl("https://dev.azure.com/acme/_git/tools"));
    expect(convertGitRemoteUrl("ssh://git@altssh.bitbucket.org:443/team/app.git", "https")).toBe(
      "https://bitbucket.org/team/app.git",
    );
    expect(convertGitRemoteUrl("ssh://git@host.example:2222/org/app.git", "https")).toBeNull();
    expect(convertGitRemoteUrl("/srv/git/app.git", "https")).toBeNull();
    expect(gitRemoteProtocol("git@github.com:org/app.git")).toBe("ssh");
    expect(parseGitTransferProgress("286.46 MiB | 19.23 MiB/s")).toEqual({
      receivedBytes: Math.round(286.46 * 1024 ** 2),
      bytesPerSecond: Math.round(19.23 * 1024 ** 2),
    });
    expect(parseGitTransferProgress("812 bytes")).toEqual({
      receivedBytes: 812,
      bytesPerSecond: null,
    });
    expect(parseGitTransferProgress("(5/5)")).toBeNull();
    expect(gitRemoteProtocol("file:///srv/git/app.git")).toBe("other");
  });
});

describe("parseGitHubRepositoryNameWithOwnerFromRemoteUrl", () => {
  it("extracts the owner and repository from common GitHub remote shapes", () => {
    expect(
      parseGitHubRepositoryNameWithOwnerFromRemoteUrl("git@github.com:T3Tools/T3Code.git"),
    ).toBe("T3Tools/T3Code");
    expect(
      parseGitHubRepositoryNameWithOwnerFromRemoteUrl("https://github.com/T3Tools/T3Code.git"),
    ).toBe("T3Tools/T3Code");
    expect(
      parseGitHubRepositoryNameWithOwnerFromRemoteUrl("https://github.acme.internal/Acme/App.git"),
    ).toBeNull();
  });
});

describe("parseGitHubRemoteSpecFromRemoteUrl", () => {
  it("parses github.com, GHES, and explicitly allowed custom GitHub hosts", () => {
    expect(parseGitHubRemoteSpecFromRemoteUrl("git@github.com:T3Tools/T3Code.git")).toEqual({
      host: "github.com",
      repository: "T3Tools/T3Code",
      repoArg: "T3Tools/T3Code",
    });
    expect(
      parseGitHubRemoteSpecFromRemoteUrl("ssh://git@github.acme.internal:2222/Acme/App.git"),
    ).toEqual({
      host: "github.acme.internal",
      repository: "Acme/App",
      repoArg: "github.acme.internal/Acme/App",
    });
    expect(parseGitHubRemoteSpecFromRemoteUrl("https://git.corp.internal/Acme/App.git")).toBeNull();
    expect(
      parseGitHubRemoteSpecFromRemoteUrl("https://git.corp.internal/Acme/App.git", {
        allowAnyHost: true,
      }),
    ).toEqual({
      host: "git.corp.internal",
      repository: "Acme/App",
      repoArg: "git.corp.internal/Acme/App",
    });
    expect(parseGitHubRemoteSpecFromRemoteUrl("https://github.com/-bad/App.git")).toBeNull();
  });
});

describe("deriveRepositoryDirectoryName", () => {
  it("uses the final repository path segment from provider identifiers and remotes", () => {
    expect(deriveRepositoryDirectoryName("t3-oss/t3-env")).toBe("t3-env");
    expect(deriveRepositoryDirectoryName("https://github.com/T3Tools/T3Code.git")).toBe("T3Code");
    expect(deriveRepositoryDirectoryName("git@github.com:T3Tools/T3Code.git")).toBe("T3Code");
    expect(deriveRepositoryDirectoryName("git@ssh.dev.azure.com:v3/acme/project/repo")).toBe(
      "repo",
    );
  });

  it("sanitizes values before using them as local directory names", () => {
    expect(deriveRepositoryDirectoryName("https://example.com/team/bad%3Aname.git")).toBe(
      "bad-name",
    );
    expect(deriveRepositoryDirectoryName("   ")).toBeNull();
  });
});

describe("isGitRepositoryMetadataCorruptionErrorMessage", () => {
  it("recognizes broken Git ref and object database failures", () => {
    expect(
      isGitRepositoryMetadataCorruptionErrorMessage(
        "Git command failed in GitVcsDriver.commitGraph: git log --all --topo-order (C:\\repo) - fatal: bad object refs/remotes/origin/HEAD",
      ),
    ).toBe(true);
    expect(
      isGitRepositoryMetadataCorruptionErrorMessage(
        "error: refs/remotes/origin/main: invalid sha1 pointer 3822d219c70a1a5deaee482ca6e796d85f01e8b3",
      ),
    ).toBe(true);
    expect(
      isGitRepositoryMetadataCorruptionErrorMessage("fatal: pack has 87 unresolved deltas"),
    ).toBe(true);
    expect(
      isGitRepositoryMetadataCorruptionErrorMessage(
        "missing tree 32d1aadc5c78d47a77066515ea21fb038d7c85c7",
      ),
    ).toBe(true);
  });

  it("does not classify ordinary Git command failures as repository corruption", () => {
    expect(isGitRepositoryMetadataCorruptionErrorMessage("Branch is behind upstream.")).toBe(false);
    expect(
      isGitRepositoryMetadataCorruptionErrorMessage(
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      ),
    ).toBe(false);
  });
});

describe("parseRepositoryWebUrlFromRemoteUrl", () => {
  it("builds https web URLs from https, ssh, and scp-style remotes", () => {
    expect(
      parseRepositoryWebUrlFromRemoteUrl("https://github.com/badcuban/fire-alarm-tycoon.git"),
    ).toBe("https://github.com/badcuban/fire-alarm-tycoon");
    expect(parseRepositoryWebUrlFromRemoteUrl("git@github.com:Threadlines/threadlines.git")).toBe(
      "https://github.com/Threadlines/threadlines",
    );
    expect(
      parseRepositoryWebUrlFromRemoteUrl("ssh://git@gitlab.company.com:2222/team/project.git"),
    ).toBe("https://gitlab.company.com/team/project");
    expect(parseRepositoryWebUrlFromRemoteUrl("git@ssh.dev.azure.com:v3/acme/project/repo")).toBe(
      "https://dev.azure.com/acme/project/_git/repo",
    );
    expect(
      parseRepositoryWebUrlFromRemoteUrl("acme@vs-ssh.visualstudio.com:v3/acme/project/repo"),
    ).toBe("https://dev.azure.com/acme/project/_git/repo");
    expect(
      parseRepositoryWebUrlFromRemoteUrl("ssh://git@altssh.bitbucket.org:443/team/app.git"),
    ).toBe("https://bitbucket.org/team/app");
    expect(parseRepositoryWebUrlFromRemoteUrl("git@ssh.dev.azure.com:invalid/path")).toBeNull();
  });

  it("returns null for local paths and missing remotes", () => {
    expect(parseRepositoryWebUrlFromRemoteUrl("/Users/demo/some/local/remote")).toBeNull();
    expect(parseRepositoryWebUrlFromRemoteUrl(null)).toBeNull();
  });
});

describe("parseCommitWebUrlFromRemoteUrl", () => {
  const sha = "abc1234def5678";

  it("builds commit URLs for GitHub, GitLab, Bitbucket Cloud, and Azure DevOps", () => {
    expect(parseCommitWebUrlFromRemoteUrl("git@github.com:Threadlines/threadlines.git", sha)).toBe(
      `https://github.com/Threadlines/threadlines/commit/${sha}`,
    );
    expect(
      parseCommitWebUrlFromRemoteUrl("https://github.acme.internal:8443/org/repo.git", sha),
    ).toBe(`https://github.acme.internal:8443/org/repo/commit/${sha}`);
    expect(
      parseCommitWebUrlFromRemoteUrl("git://github.com/Threadlines/threadlines.git", sha),
    ).toBe(`https://github.com/Threadlines/threadlines/commit/${sha}`);
    expect(
      parseCommitWebUrlFromRemoteUrl("https://gitlab.example.com:8443/acme/platform/app.git", sha),
    ).toBe(`https://gitlab.example.com:8443/acme/platform/app/-/commit/${sha}`);
    expect(parseCommitWebUrlFromRemoteUrl("git@gitlab.com:acme/platform/core/app.git", sha)).toBe(
      `https://gitlab.com/acme/platform/core/app/-/commit/${sha}`,
    );
    expect(
      parseCommitWebUrlFromRemoteUrl("ssh://git@altssh.bitbucket.org:443/team/app.git", sha),
    ).toBe(`https://bitbucket.org/team/app/commits/${sha}`);
    expect(parseCommitWebUrlFromRemoteUrl("git@ssh.dev.azure.com:v3/acme/project/repo", sha)).toBe(
      `https://dev.azure.com/acme/project/_git/repo/commit/${sha}`,
    );
    expect(
      parseCommitWebUrlFromRemoteUrl("acme@vs-ssh.visualstudio.com:v3/acme/project/repo", sha),
    ).toBe(`https://dev.azure.com/acme/project/_git/repo/commit/${sha}`);
    expect(parseCommitWebUrlFromRemoteUrl("https://acme.visualstudio.com/_git/repo", sha)).toBe(
      `https://acme.visualstudio.com/_git/repo/commit/${sha}`,
    );
    expect(parseCommitWebUrlFromRemoteUrl("git@codeberg.org:alice/widget.git", sha)).toBe(
      `https://codeberg.org/alice/widget/commit/${sha}`,
    );
    expect(
      parseCommitWebUrlFromRemoteUrl("https://forgejo.example.org:8443/team/service.git", sha),
    ).toBe(`https://forgejo.example.org:8443/team/service/commit/${sha}`);
  });

  it("returns null for unsupported hosts, local paths, or invalid SHAs", () => {
    expect(parseCommitWebUrlFromRemoteUrl("https://git.example.com/org/repo.git", sha)).toBeNull();
    expect(
      parseCommitWebUrlFromRemoteUrl("https://bitbucket.acme.internal/team/app.git", sha),
    ).toBeNull();
    expect(parseCommitWebUrlFromRemoteUrl("/Users/demo/repo", sha)).toBeNull();
    expect(parseCommitWebUrlFromRemoteUrl("git@github.com:org/repo.git", "not-a-sha")).toBeNull();
    expect(parseCommitWebUrlFromRemoteUrl("git@github.com:org/repo.git", "abc12")).toBeNull();
  });
});

describe("parseGitRemoteEndpoint", () => {
  it("parses https, ssh, and scp-style remotes", () => {
    expect(parseGitRemoteEndpoint("https://github.com/badcuban/fire-alarm-tycoon.git")).toEqual({
      scheme: "https",
      host: "github.com",
      path: "badcuban/fire-alarm-tycoon",
    });
    expect(parseGitRemoteEndpoint("git@github.com:Threadlines/threadlines.git")).toEqual({
      scheme: "ssh",
      host: "github.com",
      path: "Threadlines/threadlines",
    });
    expect(parseGitRemoteEndpoint("ssh://git@gitlab.company.com:2222/team/project.git")).toEqual({
      scheme: "ssh",
      host: "gitlab.company.com",
      path: "team/project",
    });
  });

  it("rejects local paths and unsupported shapes", () => {
    expect(parseGitRemoteEndpoint("/Users/demo/some/local/remote")).toBeNull();
    expect(parseGitRemoteEndpoint("C:\\repos\\local")).toBeNull();
    expect(parseGitRemoteEndpoint("")).toBeNull();
  });

  it("round-trips https endpoints into ssh remote URLs", () => {
    const endpoint = parseGitRemoteEndpoint("https://github.com/badcuban/fire-alarm-tycoon.git");
    expect(endpoint && buildSshRemoteUrl(endpoint)).toBe(
      "git@github.com:badcuban/fire-alarm-tycoon.git",
    );
    const azureEndpoint = parseGitRemoteEndpoint("https://dev.azure.com/acme/project/_git/repo");
    expect(azureEndpoint && buildSshRemoteUrl(azureEndpoint)).toBe(
      "git@ssh.dev.azure.com:v3/acme/project/repo",
    );
  });
});

describe("classifyGitRemoteAuthFailure", () => {
  it("classifies HTTPS credential prompt failures with the host", () => {
    const deviceNotConfigured =
      "Git command failed in GitVcsDriver.pullCurrentBranch.fetch: git fetch --no-write-fetch-head origin +refs/heads/main:refs/remotes/origin/main (/repo) - fatal: could not read Username for 'https://github.com': Device not configured";
    expect(classifyGitRemoteAuthFailure(deviceNotConfigured)).toEqual({
      kind: "https_credentials_unavailable",
      scheme: "https",
      host: "github.com",
    });

    const promptsDisabled =
      "fatal: could not read Username for 'https://gitlab.company.com': terminal prompts disabled";
    expect(classifyGitRemoteAuthFailure(promptsDisabled)).toEqual({
      kind: "https_credentials_unavailable",
      scheme: "https",
      host: "gitlab.company.com",
    });
  });

  it("classifies rejected HTTPS credentials", () => {
    expect(
      classifyGitRemoteAuthFailure(
        "fatal: Authentication failed for 'https://github.com/owner/repo.git/'",
      ),
    ).toEqual({
      kind: "https_credentials_rejected",
      scheme: "https",
      host: "github.com",
    });
  });

  it("classifies SSH permission and host key failures", () => {
    expect(
      classifyGitRemoteAuthFailure(
        "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
      ),
    ).toEqual({
      kind: "ssh_permission_denied",
      scheme: "ssh",
      host: "github.com",
    });

    expect(classifyGitRemoteAuthFailure("Host key verification failed.")).toEqual({
      kind: "ssh_host_key_verification_failed",
      scheme: "ssh",
      host: null,
    });
  });

  it("does not classify unrelated git errors", () => {
    expect(classifyGitRemoteAuthFailure("Branch is behind upstream.")).toBeNull();
    expect(classifyGitRemoteAuthFailure("fatal: bad object refs/remotes/origin/HEAD")).toBeNull();
  });
});

describe("gitRemoteAuthFailureFromError", () => {
  it("prefers the structured remoteAuth field when present", () => {
    const error = Object.assign(new Error("opaque message"), {
      _tag: "GitCommandError",
      remoteAuth: { kind: "https_credentials_unavailable", scheme: "https", host: "github.com" },
    });
    expect(gitRemoteAuthFailureFromError(error)).toEqual({
      kind: "https_credentials_unavailable",
      scheme: "https",
      host: "github.com",
    });
  });

  it("falls back to classifying the error message", () => {
    expect(
      gitRemoteAuthFailureFromError(
        new Error("fatal: could not read Username for 'https://github.com': Device not configured"),
      ),
    ).toEqual({
      kind: "https_credentials_unavailable",
      scheme: "https",
      host: "github.com",
    });
    expect(gitRemoteAuthFailureFromError(new Error("Branch is behind upstream."))).toBeNull();
  });
});

describe("commit hook and push rejection classifiers", () => {
  it("classifies explicit pre-commit and commit-msg failures without matching prepare-commit-msg or GPG", () => {
    expect(classifyGitCommitHookFailure("husky - pre-commit script failed (code 1)")).toBe(
      "pre-commit",
    );
    expect(classifyGitCommitHookFailure("husky - commit-msg hook failed (add --no-verify)")).toBe(
      "commit-msg",
    );
    expect(classifyGitCommitHookFailure(".git/hooks/pre-commit: line 2: lint: not found")).toBe(
      "pre-commit",
    );
    expect(classifyGitCommitHookFailure("prepare-commit-msg hook failed")).toBeNull();
    expect(classifyGitCommitHookFailure("error: gpg failed to sign the data")).toBeNull();
    expect(classifyGitCommitHookFailure("nothing to commit, working tree clean")).toBeNull();
  });

  it("extracts structured commitHookFailed metadata only when present on the error", () => {
    const sha = "a".repeat(40);
    const treeSha = "d".repeat(40);
    const structured = Object.assign(new Error("commit failed"), {
      commitHookFailed: {
        hookName: "pre-commit",
        branch: "feature/x",
        headSha: sha,
        expectedTreeSha: treeSha,
        commitMessage: "feat: add change",
      },
    });
    expect(gitCommitHookFailureFromError(structured)).toEqual({
      hookName: "pre-commit",
      branch: "feature/x",
      headSha: sha,
      expectedTreeSha: treeSha,
      commitMessage: "feat: add change",
    });
    expect(
      gitCommitHookFailureFromError(new Error("husky - pre-commit script failed (code 1)")),
    ).toBeNull();
  });

  it("classifies non-fast-forward push rejections while excluding auth and protected-branch failures", () => {
    expect(
      isGitPushNonFastForwardErrorMessage(
        "! [rejected] HEAD -> feature/x (non-fast-forward)\nerror: failed to push some refs",
      ),
    ).toBe(true);
    expect(
      isGitPushNonFastForwardErrorMessage("! [rejected] HEAD -> feature/x (fetch first)"),
    ).toBe(true);
    expect(isGitPushNonFastForwardErrorMessage("! [rejected] HEAD -> feature/x (stale info)")).toBe(
      true,
    );
    expect(
      isGitPushNonFastForwardErrorMessage(
        "remote: error: GH006: Protected branch update failed for refs/heads/main.\n! [remote rejected] HEAD -> main (protected branch hook declined)",
      ),
    ).toBe(false);
    expect(
      isGitPushNonFastForwardErrorMessage(
        "! [remote rejected] HEAD -> feature/x (pre-receive hook declined)",
      ),
    ).toBe(false);
    expect(
      isGitPushNonFastForwardErrorMessage(
        "remote: Permission to acme/repo.git denied to alice.\nfatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 403",
      ),
    ).toBe(false);
    expect(
      isGitPushNonFastForwardErrorMessage("! [  rejected  ] HEAD -> feature/x (non-fast-forward)"),
    ).toBe(true);
    expect(
      isGitPushNonFastForwardErrorMessage("(non-fast-forward) before [rejected] on same line"),
    ).toBe(false);
    expect(
      isGitPushNonFastForwardErrorMessage("! [rejected] HEAD -> feature/x\n(non-fast-forward)"),
    ).toBe(false);
    expect(isGitPushNonFastForwardErrorMessage("[rejected]".repeat(5_000))).toBe(false);
    expect(isGitPushNonFastForwardErrorMessage(`${"[rejected]".repeat(5_000)} (fetch first)`)).toBe(
      true,
    );
  });

  it("extracts structured pushRejected only when full SHAs and refs/heads/ ref are valid", () => {
    const pushEndpointHash = "e".repeat(64);
    const remoteHeadSha = "b".repeat(40);
    const localHeadSha = "c".repeat(40);
    const valid = Object.assign(new Error("rejected"), {
      pushRejected: {
        branch: "feature/x",
        remoteName: "origin",
        remoteBranch: "feature/x",
        remoteRef: "refs/heads/feature/x",
        remoteDisplayRef: "origin/feature/x",
        pushEndpointHash,
        remoteHeadSha,
        localHeadSha,
      },
    });
    expect(gitPushNonFastForwardFailureFromError(valid)).toEqual({
      branch: "feature/x",
      remoteName: "origin",
      remoteBranch: "feature/x",
      remoteRef: "refs/heads/feature/x",
      remoteDisplayRef: "origin/feature/x",
      pushEndpointHash,
      remoteHeadSha,
      localHeadSha,
    });
    // Abbreviated SHAs must be rejected.
    expect(
      gitPushNonFastForwardFailureFromError(
        Object.assign(new Error("rejected"), {
          pushRejected: {
            branch: "feature/x",
            remoteName: "origin",
            remoteBranch: "feature/x",
            remoteRef: "refs/heads/feature/x",
            remoteDisplayRef: "origin/feature/x",
            pushEndpointHash,
            remoteHeadSha: "bbbbbbb",
            localHeadSha,
          },
        }),
      ),
    ).toBeNull();
  });
});

describe("formatGitErrorMessage", () => {
  it("describes remote auth failures in plain language", () => {
    const message =
      "Git command failed in GitVcsDriver.pushCurrentBranch.pushUpstream: git push origin HEAD:refs/heads/main (/repo) - fatal: could not read Username for 'https://github.com': Device not configured";

    expect(formatGitErrorMessage(new Error(message))).toBe(
      "Git needs credentials for github.com, but none are configured for non-interactive use. The repository is private or requires sign-in over HTTPS.",
    );
  });

  it("says to sign in again when GitHub refuses a workflow file", () => {
    expect(
      formatGitErrorMessage(
        new Error(
          "! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)",
        ),
      ),
    ).toBe(
      "GitHub needs your permission to push GitHub Actions files. Sign out of GitHub and sign in again in Settings, under Source Control, then try again.",
    );
  });

  it("leaves out the step name a server error's message is logged with", () => {
    const error = Object.assign(
      new Error("Git manager failed in GitManager.runStackedAction: Nothing to commit."),
      { _tag: "GitManagerError", detail: "Nothing to commit." },
    );
    expect(formatGitErrorMessage(error)).toBe("Nothing to commit.");
  });

  it("keeps unrelated git errors intact", () => {
    expect(formatGitErrorMessage(new Error("Branch is behind upstream."))).toBe(
      "Branch is behind upstream.",
    );
  });
});

describe("isTemporaryWorktreeBranch", () => {
  it("matches the generated temporary worktree refName format", () => {
    expect(isTemporaryWorktreeBranch(buildTemporaryWorktreeBranchName())).toBe(true);
  });

  it("matches generated temporary worktree refs", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef`)).toBe(true);
    expect(isTemporaryWorktreeBranch(` ${WORKTREE_BRANCH_PREFIX}/deadbeef `)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/DEADBEEF`)).toBe(true);
    // A setup's branch the server names from its key: 16 hex.
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef0badf00d`)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef0bad`)).toBe(false);
  });

  it("keeps matching legacy t3code temporary worktree refs", () => {
    expect(isTemporaryWorktreeBranch("t3code/deadbeef")).toBe(true);
  });

  it("rejects non-temporary refName names", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/feature/demo`)).toBe(false);
    expect(isTemporaryWorktreeBranch("main")).toBe(false);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef-extra`)).toBe(false);
  });
});

describe("worktreeFolderNameForBranch", () => {
  it("names placeholder worktrees by their token alone", () => {
    expect(worktreeFolderNameForBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef`)).toBe("deadbeef");
    expect(worktreeFolderNameForBranch("t3code/DEADBEEF")).toBe("deadbeef");
  });

  it("flattens real branch names into one folder", () => {
    expect(worktreeFolderNameForBranch("fix/login-timeout")).toBe("fix-login-timeout");
    expect(worktreeFolderNameForBranch("main")).toBe("main");
  });
});

describe("predictNewWorktreeBaseBranch", () => {
  const predict = (
    base: Parameters<typeof predictNewWorktreeBaseBranch>[0]["base"],
    currentIsDefault: boolean,
  ) => predictNewWorktreeBaseBranch({ base, currentGitBranch: "feature/x", currentIsDefault });

  it("names the branch the setting will give when it is known without the branch list", () => {
    expect(predict({ from: "current", branch: "" }, false)).toBe("feature/x");
    expect(predict({ from: "named", branch: "develop" }, false)).toBe("develop");
    expect(predict({ from: "default", branch: "" }, true)).toBe("feature/x");
  });

  it("names nothing when only the branch list can say", () => {
    // The default branch, while the checkout is on another one.
    expect(predict({ from: "default", branch: "" }, false)).toBeNull();
    expect(predict(undefined, true)).toBeNull();
  });
});

describe("resolveNewWorktreeBaseBranch", () => {
  const refs = [
    { name: "threadlines/2d841c42", isDefault: false },
    { name: "origin/main", isDefault: true, isRemote: true, remoteName: "origin" },
    { name: "main", isDefault: true },
    { name: "develop", isDefault: false },
    { name: "upstream/release", isDefault: false, isRemote: true, remoteName: "upstream" },
    { name: "origin/release", isDefault: false, isRemote: true, remoteName: "origin" },
  ];
  const resolve = (base: { from: "default" | "current" | "named"; branch?: string }) =>
    resolveNewWorktreeBaseBranch({
      base: { branch: "", ...base },
      refs,
      currentBranch: "threadlines/2d841c42",
    });

  it("starts from the local default branch, not the checkout's current branch", () => {
    expect(resolve({ from: "default" })).toBe("main");
    expect(resolve({ from: "current" })).toBe("threadlines/2d841c42");
  });

  it("starts from the named branch, a remote's copy when there is no local one", () => {
    expect(resolve({ from: "named", branch: "develop" })).toBe("develop");
    expect(resolve({ from: "named", branch: "release" })).toBe("origin/release");
    expect(resolve({ from: "named", branch: "upstream/release" })).toBe("upstream/release");
  });

  it("uses the default branch when the setting's branch isn't there", () => {
    expect(resolve({ from: "named", branch: "trunk" })).toBe("main");
    expect(resolve({ from: "named" })).toBe("main");
    expect(
      resolveNewWorktreeBaseBranch({
        base: { from: "current", branch: "" },
        refs,
        currentBranch: null,
      }),
    ).toBe("main");
  });

  it("falls back to the current branch when no default branch is known", () => {
    expect(
      resolveNewWorktreeBaseBranch({
        base: { from: "named", branch: "trunk" },
        refs: [{ name: "feature/x", isDefault: false }],
        currentBranch: "feature/x",
      }),
    ).toBe("feature/x");
    expect(
      resolveNewWorktreeBaseBranch({
        base: { from: "default", branch: "" },
        refs: [],
        currentBranch: null,
      }),
    ).toBeNull();
  });
});

describe("buildWorkBranchName", () => {
  it("keeps a known kind and one description segment", () => {
    expect(buildWorkBranchName("fix/login-timeout")).toBe("fix/login-timeout");
    expect(buildWorkBranchName("refs/heads/Docs/Setup Guide")).toBe("docs/setup-guide");
    expect(buildWorkBranchName("feat/settings/dark-mode")).toBe("feat/settings-dark-mode");
  });

  it("maps common spellings of a kind", () => {
    expect(buildWorkBranchName("Bugfix/Login Timeout")).toBe("fix/login-timeout");
    expect(buildWorkBranchName("feature/dark-mode")).toBe("feat/dark-mode");
  });

  it("files a missing or unknown kind under chore", () => {
    expect(buildWorkBranchName("login timeout")).toBe("chore/login-timeout");
    expect(buildWorkBranchName("threadlines/login-timeout")).toBe(
      "chore/threadlines-login-timeout",
    );
    expect(buildWorkBranchName("constructor/update")).toBe("chore/constructor-update");
    expect(buildWorkBranchName("fix")).toBe("fix/update");
    expect(buildWorkBranchName("  ")).toBe("chore/update");
  });

  it("prepends a configured branch prefix without doubling an existing match", () => {
    expect(buildWorkBranchName("fix/login-timeout", "will/")).toBe("will/fix/login-timeout");
    expect(buildWorkBranchName("feat/dark-mode", "feat")).toBe("feat/dark-mode");
    expect(buildWorkBranchName("login timeout", "team/will")).toBe("team/will/chore/login-timeout");
  });
});

describe("normalizeBranchPrefix and resolveAutoFeatureBranchName", () => {
  it("normalizes user branch prefixes into safe git ref segments", () => {
    expect(normalizeBranchPrefix("  refs/heads/Will/Team..A.lock/  ")).toBe("will/team.a");
    expect(normalizeBranchPrefix("///...---")).toBe("");
    expect(normalizeBranchPrefix(null)).toBe("");
  });

  it("applies configured branch prefixes and deduplicates collisions", () => {
    expect(resolveAutoFeatureBranchName([], "feature/add-login", "will/")).toBe("will/add-login");
    expect(resolveAutoFeatureBranchName(["will/add-login"], "add-login", "will")).toBe(
      "will/add-login-2",
    );
    expect(resolveAutoFeatureBranchName([], "will/add-login", "will")).toBe("will/add-login");
    // Avoid Git D/F ref conflict when an existing branch equals the prefix.
    expect(resolveAutoFeatureBranchName(["team"], "add-login", "team/")).toBe("team-add-login");
  });

  it("validates custom gitBinaryPath and jjBinaryPath values per platform", () => {
    expect(validateCustomGitBinaryPath("")).toBeNull();
    expect(validateCustomGitBinaryPath("git")).toBeNull();
    expect(validateCustomGitBinaryPath("/opt/homebrew/bin/git")).toBeNull();
    expect(validateCustomGitBinaryPath("C:\\Program Files\\Git\\cmd\\git.exe")).toBeNull();
    expect(validateCustomGitBinaryPath("./tools/git")).not.toBeNull();
    expect(validateCustomGitBinaryPath("../git")).not.toBeNull();
    expect(validateCustomGitBinaryPath("git-wrapper")).not.toBeNull();
    expect(validateCustomGitBinaryPath("C:git.exe")).not.toBeNull();

    // Host-OS enforcement rejects Windows drive paths on POSIX and POSIX paths on Windows.
    expect(validateCustomGitBinaryPath("C:/tools/git", "posix")).not.toBeNull();
    expect(validateCustomGitBinaryPath("\\\\server\\share\\git.exe", "posix")).not.toBeNull();
    expect(validateCustomGitBinaryPath("/opt/homebrew/bin/git", "windows")).not.toBeNull();

    expect(validateCustomJjBinaryPath("")).toBeNull();
    expect(validateCustomJjBinaryPath("jj")).toBeNull();
    expect(validateCustomJjBinaryPath("/opt/homebrew/bin/jj", "posix")).toBeNull();
    expect(validateCustomJjBinaryPath("C:\\tools\\jj.exe", "windows")).toBeNull();
    expect(validateCustomJjBinaryPath("\\\\server\\share\\jj.exe", "windows")).toBeNull();
    expect(validateCustomJjBinaryPath("//server/share/jj.exe", "windows")).toBeNull();
    expect(validateCustomJjBinaryPath("C:/tools/jj", "posix")).not.toBeNull();
    expect(validateCustomJjBinaryPath("/usr/local/bin/jj", "windows")).not.toBeNull();
    expect(validateCustomJjBinaryPath("./tools/jj", "posix")).not.toBeNull();
    expect(validateCustomJjBinaryPath("/opt/bin/jj\0bad", "posix")).not.toBeNull();
  });

  it("validates custom worktreesDirectory paths per target platform", () => {
    expect(validateWorktreesDirectory("", "posix")).toBeNull();
    expect(validateWorktreesDirectory("~/worktrees", "posix")).toBeNull();
    expect(validateWorktreesDirectory("/Users/will/worktrees", "posix")).toBeNull();
    expect(validateWorktreesDirectory("C:\\worktrees\\threadlines", "windows")).toBeNull();
    expect(validateWorktreesDirectory("\\\\server\\share\\worktrees", "windows")).toBeNull();
    expect(validateWorktreesDirectory("~\\worktrees", "windows")).toBeNull();
    expect(validateWorktreesDirectory("~/worktrees", "windows")).toBeNull();

    // Platform mismatches must fail so Windows paths aren't resolved relative on POSIX.
    expect(validateWorktreesDirectory("C:\\worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("~\\worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/Users/will/worktrees", "windows")).not.toBeNull();

    // Unsafe roots, traversal, .git segments, bare ~, and relative paths are rejected.
    expect(validateWorktreesDirectory("~", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("~/", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("~other/worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("C:\\", "windows")).not.toBeNull();
    expect(validateWorktreesDirectory("\\\\server\\share", "windows")).not.toBeNull();
    expect(validateWorktreesDirectory("./worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/Users/will/../worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/Users/will/repo/.git/worktrees", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/Users/will/repo/.jj/workspaces", "posix")).not.toBeNull();
    expect(validateWorktreesDirectory("/Users/will/worktrees\0bad", "posix")).not.toBeNull();
  });
});

describe("applyGitStatusStreamEvent", () => {
  it("treats a remote-only update as a repository when local state is missing", () => {
    const remote: VcsStatusRemoteResult = {
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    };

    expect(applyGitStatusStreamEvent(null, { _tag: "remoteUpdated", remote })).toEqual({
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    });
  });

  it("preserves local-only fields when applying a remote update", () => {
    const current: VcsStatusResult = {
      isRepo: true,
      vcsKind: "jj",
      jj: {
        changeId: "k".repeat(32),
        shortChangeId: "kkkkkkkk",
        description: "WIP",
        isEmpty: false,
        hasConflicts: false,
        workspaceName: "default",
        colocated: true,
        bookmarksOnWorkingCopy: ["feature/demo"],
        bookmarksOnParent: [],
      },
      repositoryRoot: "/repo",
      repositoryRootRelation: "ancestor",
      sourceControlProvider: {
        kind: "github",
        name: "GitHub",
        baseUrl: "https://github.com",
      },
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature/demo",
      headSha: "4f1c2d9",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/demo.ts", insertions: 1, deletions: 0 }],
        insertions: 1,
        deletions: 0,
      },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };

    const remote: VcsStatusRemoteResult = {
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      upstreamHeadSha: "9e0b7a1",
      pr: null,
    };

    expect(applyGitStatusStreamEvent(current, { _tag: "remoteUpdated", remote })).toEqual({
      ...current,
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      upstreamHeadSha: "9e0b7a1",
      pr: null,
    });
  });

  it("keeps the upstream commit when applying a local update", () => {
    const current: VcsStatusResult = {
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature/demo",
      headSha: "9e0b7a1",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      upstreamHeadSha: "9e0b7a1",
      pr: null,
    };

    const updated = applyGitStatusStreamEvent(current, {
      _tag: "localUpdated",
      local: {
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "feature/demo",
        headSha: "c3d4e5f",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      },
    });
    expect(updated.headSha).toBe("c3d4e5f");
    expect(updated.upstreamHeadSha).toBe("9e0b7a1");
  });

  // A deleted checkout's status must not flip back to a plain "not a repo" the
  // first time a remote update rebuilds the local part — that collapses the
  // whole missing-checkout recovery UI moments after it appears.
  it("keeps pathMissing across a remote update", () => {
    const current: VcsStatusResult = {
      isRepo: false,
      pathMissing: true,
      storedWorktreeThreadId: "thread-1",
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };

    const updated = applyGitStatusStreamEvent(current, {
      _tag: "remoteUpdated",
      remote: { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null },
    });
    expect(updated.pathMissing).toBe(true);
    expect(updated.storedWorktreeThreadId).toBe("thread-1");
  });
});

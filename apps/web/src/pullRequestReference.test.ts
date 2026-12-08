import { describe, expect, it } from "vite-plus/test";

import { parsePullRequestReference } from "./pullRequestReference";

describe("parsePullRequestReference", () => {
  it("accepts GitHub pull request URLs", () => {
    expect(parsePullRequestReference("https://github.com/Threadlines/threadlines/pull/42")).toBe(
      "https://github.com/Threadlines/threadlines/pull/42",
    );
  });

  it("accepts Azure DevOps pull request URLs", () => {
    expect(
      parsePullRequestReference("https://dev.azure.com/acme/project/_git/t3code/pullrequest/42"),
    ).toBe("https://dev.azure.com/acme/project/_git/t3code/pullrequest/42");
  });

  it("accepts GitLab merge request URLs", () => {
    expect(parsePullRequestReference("https://gitlab.com/group/project/-/merge_requests/42")).toBe(
      "https://gitlab.com/group/project/-/merge_requests/42",
    );
  });

  it("accepts Bitbucket Cloud pull request URLs", () => {
    expect(
      parsePullRequestReference("https://bitbucket.org/acme/widgets/pull-requests/42/diff"),
    ).toBe("https://bitbucket.org/acme/widgets/pull-requests/42/diff");
  });

  it("accepts Codeberg, Gitea, and Forgejo pull request URLs and tea checkout commands", () => {
    expect(parsePullRequestReference("https://codeberg.org/alice/widget/pulls/42")).toBe(
      "https://codeberg.org/alice/widget/pulls/42",
    );
    expect(
      parsePullRequestReference("https://git.company.internal:8443/team/app/pulls/19/files"),
    ).toBe("https://git.company.internal:8443/team/app/pulls/19/files");
    expect(parsePullRequestReference("tea pr checkout 42")).toBe("42");
    expect(parsePullRequestReference("tea pulls checkout #19")).toBe("19");
    expect(
      parsePullRequestReference("tea pr checkout https://codeberg.org/alice/widget/pulls/42"),
    ).toBe("https://codeberg.org/alice/widget/pulls/42");
  });

  it("accepts legacy and short-form Azure DevOps pull request URLs", () => {
    expect(
      parsePullRequestReference("https://acme.visualstudio.com/project/_git/t3code/pullrequest/42"),
    ).toBe("https://acme.visualstudio.com/project/_git/t3code/pullrequest/42");
    expect(
      parsePullRequestReference("https://dev.azure.com/acme/_git/t3code/pullrequest/42?_a=files"),
    ).toBe("https://dev.azure.com/acme/_git/t3code/pullrequest/42?_a=files");
    expect(
      parsePullRequestReference("https://acme.visualstudio.com/_git/t3code/pullrequest/42"),
    ).toBe("https://acme.visualstudio.com/_git/t3code/pullrequest/42");
  });

  it("accepts raw numbers", () => {
    expect(parsePullRequestReference("42")).toBe("42");
  });

  it("accepts #number references", () => {
    expect(parsePullRequestReference("#42")).toBe("42");
  });

  it("accepts gh pr checkout commands with raw numbers", () => {
    expect(parsePullRequestReference("gh pr checkout 42")).toBe("42");
  });

  it("accepts gh pr checkout commands with #number references", () => {
    expect(parsePullRequestReference("gh pr checkout #42")).toBe("42");
  });

  it("accepts gh pr checkout commands with GitHub pull request URLs", () => {
    expect(
      parsePullRequestReference(
        "gh pr checkout https://github.com/Threadlines/threadlines/pull/42",
      ),
    ).toBe("https://github.com/Threadlines/threadlines/pull/42");
  });

  it("accepts glab mr checkout commands with raw numbers", () => {
    expect(parsePullRequestReference("glab mr checkout 42")).toBe("42");
  });

  it("accepts az repos pr checkout commands with raw numbers", () => {
    expect(parsePullRequestReference("az repos pr checkout --id 42")).toBe("42");
  });

  it("accepts az repos pr checkout commands with equals-style ids", () => {
    expect(parsePullRequestReference("az repos pr checkout --id=42")).toBe("42");
  });

  it("accepts az repos pr checkout commands with extra flags", () => {
    expect(parsePullRequestReference("az repos pr checkout --id 42 --remote-name origin")).toBe(
      "42",
    );
  });

  it("accepts GitHub Enterprise and self-hosted GitLab custom-domain URLs", () => {
    expect(parsePullRequestReference("https://git.corp.internal/acme/app/pull/42")).toBe(
      "https://git.corp.internal/acme/app/pull/42",
    );
    expect(
      parsePullRequestReference("https://code.corp.internal/group/app/-/merge_requests/42"),
    ).toBe("https://code.corp.internal/group/app/-/merge_requests/42");
  });

  it("rejects non-pull-request input and Azure DevOps SSH hosts", () => {
    expect(parsePullRequestReference("feature/my-branch")).toBeNull();
    expect(
      parsePullRequestReference(
        "https://ssh.dev.azure.com/acme/project/_git/t3code/pullrequest/42",
      ),
    ).toBeNull();
    expect(
      parsePullRequestReference(
        "https://vs-ssh.visualstudio.com/project/_git/t3code/pullrequest/42",
      ),
    ).toBeNull();
  });
});

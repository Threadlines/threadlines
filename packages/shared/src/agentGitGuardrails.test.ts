import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  areAgentGitBlockedScopesEqual,
  BROKEN_GIT_COMMIT_STDIN_REASON,
  evaluateAgentGitCommand,
  evaluateUnconditionalAgentGitCommand,
  formatAgentGitBlockedScopesDescription,
  formatAgentGitBlockedScopesTriggerLabel,
  formatAgentGitRulesInstruction,
  hasAiAttributionTrailer,
  hasConfiguredRuleForInspection,
  inspectAgentGitCommand,
  normalizeAgentGitBlockedScopes,
  resolveActiveAgentGitScopes,
  type AgentGitTurnPolicy,
} from "./agentGitGuardrails.ts";

describe("agentGitGuardrails", () => {
  describe("scope normalization and formatting", () => {
    it("deduplicates and sorts blocked scopes into canonical order", () => {
      expect(normalizeAgentGitBlockedScopes(["scheduledTasks", "chats", "scheduledTasks"])).toEqual(
        ["chats", "scheduledTasks"],
      );
      expect(
        areAgentGitBlockedScopesEqual(["goals", "childThreads"], ["childThreads", "goals"]),
      ).toBe(true);
    });

    it("formats clear trigger labels and full descriptions", () => {
      expect(formatAgentGitBlockedScopesTriggerLabel([])).toBe("Allowed everywhere");
      expect(formatAgentGitBlockedScopesDescription([])).toBe("Allowed everywhere");

      expect(
        formatAgentGitBlockedScopesTriggerLabel([
          "chats",
          "childThreads",
          "goals",
          "scheduledTasks",
        ]),
      ).toBe("Blocked everywhere");
      expect(
        formatAgentGitBlockedScopesDescription([
          "chats",
          "childThreads",
          "goals",
          "scheduledTasks",
        ]),
      ).toBe("Blocked everywhere");

      expect(
        formatAgentGitBlockedScopesTriggerLabel(["childThreads", "goals", "scheduledTasks"]),
      ).toBe("Allowed in chats only");
      expect(
        formatAgentGitBlockedScopesDescription(["childThreads", "goals", "scheduledTasks"]),
      ).toBe("Blocked in child threads, /goal runs, and scheduled tasks");

      expect(formatAgentGitBlockedScopesTriggerLabel(["scheduledTasks"])).toBe(
        "Blocked in scheduled tasks",
      );
      expect(formatAgentGitBlockedScopesTriggerLabel(["goals", "scheduledTasks"])).toBe(
        "Blocked in /goal runs, scheduled tasks",
      );
    });
  });

  describe("resolveActiveAgentGitScopes", () => {
    const base = {
      goalActive: false,
      isAttachedChild: false,
      hasRemoteOrigin: false,
      stopsWithParent: false,
      hasScheduledRun: false,
    };

    it("falls back to chats when no automated scope applies", () => {
      expect(resolveActiveAgentGitScopes(base)).toEqual(["chats"]);
    });

    it("returns goals only when an interactive chat runs a /goal", () => {
      expect(resolveActiveAgentGitScopes({ ...base, goalActive: true })).toEqual(["goals"]);
    });

    it("unions overlapping scopes such as a /goal inside an attached child thread", () => {
      expect(
        resolveActiveAgentGitScopes({ ...base, isAttachedChild: true, goalActive: true }),
      ).toEqual(["childThreads", "goals"]);
    });

    it("treats a child thread request turn as childThreads, not a child report to parent", () => {
      expect(
        resolveActiveAgentGitScopes({
          ...base,
          turnOrigin: "other_thread",
          fromThreadKind: "request",
        }),
      ).toEqual(["childThreads"]);
      expect(
        resolveActiveAgentGitScopes({
          ...base,
          turnOrigin: "other_thread",
          fromThreadKind: "report",
        }),
      ).toEqual(["chats"]);
    });

    it("applies scheduledTasks for task turns and scheduled runs, but switches to chats on person takeover", () => {
      expect(
        resolveActiveAgentGitScopes({
          ...base,
          turnOrigin: "task",
          scheduledTaskId: "task-1",
        }),
      ).toEqual(["scheduledTasks"]);
      expect(resolveActiveAgentGitScopes({ ...base, hasScheduledRun: true })).toEqual([
        "scheduledTasks",
      ]);
      expect(
        resolveActiveAgentGitScopes({
          ...base,
          hasScheduledRun: true,
          turnOrigin: "person",
          isPersonTurn: true,
        }),
      ).toEqual(["chats"]);
    });
  });

  describe("inspectAgentGitCommand", () => {
    it("allows read-only git and hosting CLI commands", () => {
      for (const cmd of [
        "git status",
        "git diff --stat",
        "git log -n 10",
        "git show HEAD",
        "git commit --dry-run",
        "git commit --porcelain",
        "git commit --short",
        "git push --dry-run origin main",
        "git push -n origin main",
        "git push -nu origin feat",
        "gh pr view 123",
        "gh pr list",
        "gh pr checks 123",
        "gh api repos/org/repo/pulls",
        "glab mr view 42",
        "glab api projects/1/merge_requests",
        "az repos pr show --id 12",
        "tea pr list",
        "tea pulls checkout 4",
        'echo "git push --force"',
      ]) {
        expect(inspectAgentGitCommand(cmd, "posix"), cmd).toEqual({
          commits: false,
          push: false,
          forcePush: false,
          pullRequests: false,
          aiTrailers: false,
        });
      }
    });

    it("recognizes real git commit invocations including -n (--no-verify) and -m '--dry-run'", () => {
      expect(inspectAgentGitCommand('git commit -n -m "bypass hooks"', "posix").commits).toBe(true);
      expect(inspectAgentGitCommand('git commit -m "--dry-run"', "posix").commits).toBe(true);
      expect(inspectAgentGitCommand('git commit -am "--porcelain"', "posix").commits).toBe(true);
      expect(
        inspectAgentGitCommand("git -C /tmp/repo commit --amend --no-edit", "posix").commits,
      ).toBe(true);
      expect(
        inspectAgentGitCommand("git commit --dry-run --no-dry-run -m ok", "posix").commits,
      ).toBe(true);
    });

    it("distinguishes regular git push from force-push variants", () => {
      expect(inspectAgentGitCommand("git push origin feat", "posix")).toMatchObject({
        push: true,
        forcePush: false,
      });
      expect(inspectAgentGitCommand("git push -o --force origin feat", "posix")).toMatchObject({
        push: true,
        forcePush: false,
      });
      expect(inspectAgentGitCommand("git push -uo ci.skip origin feat", "posix")).toMatchObject({
        push: true,
        forcePush: false,
      });
      expect(
        inspectAgentGitCommand("git push --force-if-includes origin feat", "posix"),
      ).toMatchObject({
        push: true,
        forcePush: false,
      });
      for (const forced of [
        "git push --force origin feat",
        "git push -f origin feat",
        "git push -uf origin feat",
        "git push --force-with-lease origin feat",
        "git push --force-with-lease=feat:abc123 origin feat",
        "git push --force-with-lease --force-if-includes origin feat",
        "git push --mirror origin",
        "git push origin +HEAD:feat",
        "git push -- origin +feat",
        'bash -c "git push --force origin feat"',
      ]) {
        expect(inspectAgentGitCommand(forced, "posix"), forced).toMatchObject({
          push: true,
          forcePush: true,
        });
      }
    });

    it("detects PR and MR creation/merge across gh, glab, and az while skipping value flags", () => {
      for (const prCmd of [
        'gh pr create --title "Fix" --body "Done"',
        "gh -R org/repo pr create --fill",
        "gh pr merge 42 --squash",
        'gh api repos/org/repo/pulls -X POST -f title="Fix"',
        'gh api repos/org/repo/pulls -f title="Fix"',
        'glab -R group/proj mr create --title "Fix"',
        "glab mr merge 7",
        'glab api projects/1/merge_requests -X POST -f title="Fix"',
        'az repos pr create --org https://dev.azure.com/o --project p --title "Fix"',
        "az repos pr update --id 9 --status completed",
        "az repos pr update --id 9 --auto-complete true",
        'tea pr create --title "Fix" --description "Done"',
        "tea -r org/repo pulls merge 14",
        'tea pull create --title "Another"',
      ]) {
        expect(inspectAgentGitCommand(prCmd, "posix").pullRequests, prCmd).toBe(true);
      }
      expect(
        inspectAgentGitCommand('az repos pr update --id 9 --title "Rename"', "posix").pullRequests,
      ).toBe(false);
      expect(
        inspectAgentGitCommand(
          'tea pr create --title "Fix" --description "Done\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
          "posix",
        ),
      ).toMatchObject({ pullRequests: true, aiTrailers: true });
      expect(
        inspectAgentGitCommand(
          'tea pr edit 14 --description "Updated\n\nGenerated with Claude"',
          "posix",
        ),
      ).toMatchObject({ pullRequests: false, aiTrailers: true });
    });

    it("does not misclassify a quoted cat heredoc as shell code when sh runs separately", () => {
      const cmd = `cat <<'EOF'
git push --force origin main
EOF
sh -c "echo done"`;
      expect(inspectAgentGitCommand(cmd, "posix")).toEqual({
        commits: false,
        push: false,
        forcePush: false,
        pullRequests: false,
        aiTrailers: false,
      });
    });

    it("detects commands piped into a shell via heredoc", () => {
      const cmd = `cat <<'EOF' | sh
git push --force origin main
EOF`;
      expect(inspectAgentGitCommand(cmd, "posix")).toMatchObject({
        push: true,
        forcePush: true,
      });
    });

    it("detects AI co-author and generated-with trailers in commit and PR commands while allowing human co-authors and fenced examples", () => {
      expect(
        inspectAgentGitCommand(
          `git commit -m "$(cat <<'EOF'
It's working!

Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>
EOF
)"`,
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: true });

      expect(
        inspectAgentGitCommand(
          'git commit -am "feat: test\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: true });

      expect(
        inspectAgentGitCommand(
          'gh pr create --title "Test" --body "Summary\n\n🤖 Generated with [Claude Code](https://claude.com)"',
          "posix",
        ),
      ).toMatchObject({ pullRequests: true, aiTrailers: true });

      expect(
        inspectAgentGitCommand(
          'echo "feat: x\n\nCo-Authored-By: Codex <noreply@openai.com>" | git commit -F -',
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: true });

      // Human co-author is allowed.
      expect(
        inspectAgentGitCommand(
          'git commit -m "feat: pair\n\nCo-Authored-By: Alice Smith <alice@example.com>"',
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: false });

      // Fenced code example is ignored.
      expect(
        hasAiAttributionTrailer(
          "Example:\n```txt\nCo-Authored-By: Claude <noreply@anthropic.com>\nGenerated with Claude Code\n```",
        ),
      ).toBe(false);

      // Ordinary non-git cat with trailer text is not flagged.
      expect(
        inspectAgentGitCommand(
          "cat <<'EOF'\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF",
          "posix",
        ).aiTrailers,
      ).toBe(false);

      // Apostrophe inside a quoted heredoc in $(cat <<'EOF' ...) must not swallow a following push.
      expect(
        inspectAgentGitCommand(
          "git commit -m \"$(cat <<'EOF'\nIt's done\nEOF\n)\" && git push origin feat",
          "posix",
        ),
      ).toMatchObject({ commits: true, push: true });

      // Command substitution inside an unquoted heredoc executes and is detected; quoted is not.
      expect(
        inspectAgentGitCommand("cat <<EOF\n$(git push origin feat)\nEOF", "posix"),
      ).toMatchObject({ push: true });
      expect(
        inspectAgentGitCommand("cat <<'EOF'\n$(git push origin feat)\nEOF", "posix"),
      ).toMatchObject({ push: false });

      // Attached short flags (-XPUT) and GraphQL PR mutations are caught.
      expect(inspectAgentGitCommand("gh api repos/o/r/pulls/1/merge -XPUT", "posix")).toMatchObject(
        { pullRequests: true },
      );
      expect(
        inspectAgentGitCommand(
          'gh api graphql -f query="mutation { mergePullRequest(input:{pullRequestId:\\"1\\"}) { pullRequest { id } } }"',
          "posix",
        ),
      ).toMatchObject({ pullRequests: true });

      // Git --trailer with `=`, `gh pr create --body=...`, and piped `printf` footers are detected.
      expect(
        inspectAgentGitCommand(
          "git commit -m 'feat: x' --trailer 'Co-Authored-By=Claude <noreply@anthropic.com>'",
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: true });
      expect(
        inspectAgentGitCommand(
          "gh pr create --title=Fix --body='Generated with Claude Code'",
          "posix",
        ),
      ).toMatchObject({ pullRequests: true, aiTrailers: true });
      expect(
        inspectAgentGitCommand(
          "printf '%s\\n' 'Generated with Claude Code' | git commit -F -",
          "posix",
        ),
      ).toMatchObject({ commits: true, aiTrailers: true });

      // `git commit --long` implies dry-run; `echo 'git push' | sh -c cat` does not execute stdin.
      expect(inspectAgentGitCommand("git commit --long", "posix")).toMatchObject({
        commits: false,
      });
      expect(inspectAgentGitCommand("echo 'git push' | sh -c cat", "posix")).toMatchObject({
        push: false,
      });
    });
  });

  describe("evaluateAgentGitCommand and formatAgentGitRulesInstruction", () => {
    it("returns allowed and undefined instructions when no rules apply", () => {
      const policy: AgentGitTurnPolicy = {
        activeScopes: ["chats"],
        rules: {
          blockCommitsIn: [],
          blockPushIn: ["scheduledTasks"],
          blockPullRequestsIn: [],
          blockForcePushIn: [],
          blockAiTrailers: false,
        },
      };
      expect(evaluateAgentGitCommand("git push origin feat", policy, "posix")).toEqual({
        allowed: true,
      });
      expect(formatAgentGitRulesInstruction(policy)).toBeUndefined();
    });

    it("blocks matching actions with clear scope-specific reasons and formats concise instructions", () => {
      const policy: AgentGitTurnPolicy = {
        activeScopes: ["childThreads", "goals"],
        rules: {
          blockCommitsIn: [],
          blockPushIn: ["childThreads"],
          blockPullRequestsIn: ["goals"],
          blockForcePushIn: ["chats", "childThreads", "goals", "scheduledTasks"],
          blockAiTrailers: true,
        },
      };

      const pushVerdict = evaluateAgentGitCommand("git push origin feat", policy, "posix");
      expect(pushVerdict).toMatchObject({
        allowed: false,
        rule: "push",
        matchingScopes: ["childThreads"],
      });

      const forceVerdict = evaluateAgentGitCommand("git push --force origin feat", policy, "posix");
      expect(forceVerdict).toMatchObject({
        allowed: false,
        rule: "forcePush",
        matchingScopes: ["childThreads", "goals"],
      });

      const prVerdict = evaluateAgentGitCommand('gh pr create --title "x"', policy, "posix");
      expect(prVerdict).toMatchObject({
        allowed: false,
        rule: "pullRequests",
        matchingScopes: ["goals"],
      });

      const instruction = formatAgentGitRulesInstruction(policy);
      expect(instruction).toContain("<agent_git_rules>");
      expect(instruction).toContain("Do not run `git push`");
      expect(instruction).toContain("Do not create or merge pull requests");
      expect(instruction).toContain("Never add AI `Co-Authored-By:`");
      // When all pushes are blocked, don't redundantly repeat force-push line.
      expect(instruction).not.toContain("Do not force-push");
    });

    it("detects configured rules across both computer defaults and project overrides", () => {
      const projectA = ProjectId.make("project-a");
      const inspection = inspectAgentGitCommand("git push origin feat", "posix");
      expect(hasConfiguredRuleForInspection(DEFAULT_SERVER_SETTINGS, inspection)).toBe(false);
      expect(
        hasConfiguredRuleForInspection(
          {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlProjectOverrides: {
              [projectA]: { agentGitBlockPushIn: ["scheduledTasks"] },
            },
          },
          inspection,
        ),
      ).toBe(true);
    });

    it("detects Jujutsu commit, describe, new, squash, split, metaedit, push, and gerrit upload commands", () => {
      for (const cmd of [
        'jj commit -m "ship"',
        'jj -R /tmp/repo ci -m "ship"',
        'jj describe -m "wip"',
        "jj desc -r @-",
        'jj new -m "next"',
        "jj squash",
        "jj split",
      ]) {
        expect(inspectAgentGitCommand(cmd, "posix")).toMatchObject({
          commits: true,
          push: false,
          forcePush: false,
        });
      }

      // Every non-dry-run `jj git push` is both a push and force-capable.
      expect(inspectAgentGitCommand("jj git push --bookmark feat", "posix")).toMatchObject({
        commits: false,
        push: true,
        forcePush: true,
      });
      expect(
        inspectAgentGitCommand("jj --config user.name=Bot git push --remote origin", "posix"),
      ).toMatchObject({
        push: true,
        forcePush: true,
      });
      expect(
        inspectAgentGitCommand("jj git push --dry-run --bookmark feat", "posix"),
      ).toMatchObject({
        push: false,
        forcePush: false,
      });

      // Gerrit upload counts as push unless --dry-run.
      expect(inspectAgentGitCommand("jj gerrit upload -r @-", "posix")).toMatchObject({
        push: true,
        forcePush: false,
      });
      expect(inspectAgentGitCommand("jj gerrit upload --dry-run -r @-", "posix")).toMatchObject({
        push: false,
        forcePush: false,
      });

      // Read-only and help invocations are allowed.
      for (const safeCmd of [
        "jj status",
        "jj diff",
        "jj log -r @",
        "jj commit --help",
        "jj commit --editor --help",
        "jj git push --help",
      ]) {
        expect(inspectAgentGitCommand(safeCmd, "posix")).toEqual({
          commits: false,
          push: false,
          forcePush: false,
          pullRequests: false,
          aiTrailers: false,
        });
      }

      // AI trailer inspection across jj commit/describe/metaedit (including after boolean --editor) and piped stdin.
      expect(
        inspectAgentGitCommand(
          'jj commit --editor -m "fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
          "posix",
        ),
      ).toMatchObject({
        commits: true,
        aiTrailers: true,
      });
      expect(
        inspectAgentGitCommand(
          'jj metaedit -m "fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
          "posix",
        ),
      ).toMatchObject({
        commits: false,
        aiTrailers: true,
      });
      expect(
        inspectAgentGitCommand(
          "printf '%s\\n' 'feat' '' 'Generated with Claude Code' | jj describe --stdin",
          "posix",
        ),
      ).toMatchObject({
        commits: true,
        aiTrailers: true,
      });

      // Force-push-only policy blocks plain `jj git push`.
      const forceOnlyPolicy: AgentGitTurnPolicy = {
        activeScopes: ["chats"],
        rules: {
          blockCommitsIn: [],
          blockPushIn: [],
          blockPullRequestsIn: [],
          blockForcePushIn: ["chats"],
          blockAiTrailers: false,
        },
      };
      expect(
        evaluateAgentGitCommand("jj git push --bookmark feat", forceOnlyPolicy, "posix"),
      ).toMatchObject({
        allowed: false,
        rule: "forcePush",
      });
      expect(formatAgentGitRulesInstruction(forceOnlyPolicy)).toContain("jj git push");
    });
  });

  describe("broken stdin-reading git commit guard", () => {
    it("blocks git commit reading from stdin when nothing feeds stdin", () => {
      const blockedCommands = [
        "git commit -q -F - < /dev/stdin",
        "git commit -F -",
        "git commit -F-",
        "git commit -qF -",
        "git commit -qF-",
        "git commit --file=-",
        "git commit --file -",
        "git commit -F /dev/stdin",
        "git commit --file=/dev/stdin",
        "git commit -F /dev/fd/0",
        "git commit -F /proc/self/fd/0",
        "git commit -F - < /dev/fd/0",
        "git commit -F - 3<msg.txt",
        "git commit -F - <&3 3<msg.txt",
        "sh -c 'git commit -F -'",
        "(exec < msg.txt); git commit -F -",
        "git commit --dry-run -F -",
      ];
      for (const command of blockedCommands) {
        expect(evaluateUnconditionalAgentGitCommand(command, "posix"), command).toEqual({
          allowed: false,
          rule: "stdinCommit",
          matchingScopes: [],
          reason: BROKEN_GIT_COMMIT_STDIN_REASON,
        });
      }
    });

    it("allows git commit when stdin is fed or a real file / -m is used", () => {
      const allowedCommands = [
        'git commit -m "feat: add guard"',
        "git commit -F /tmp/commit-msg.txt",
        "git commit --file=/tmp/commit-msg.txt",
        "git commit --help -F -",
        "git commit -h -F -",
        "git commit -F - <<'EOF'\nfeat: add guard\nEOF",
        "git commit -F - <<-EOF\n\tfeat: add guard\nEOF",
        'git commit -F - <<< "feat: add guard"',
        'printf "feat: add guard\\n" | git commit -F -',
        'printf "feat: add guard\\n" |\ngit commit -F -',
        "printf 'feat: add guard\\n' | sh -c 'git commit -F -'",
        "printf 'feat: add guard\\n' | (cd sub && git commit -F -)",
        "{ git commit -F -; } < msg.txt",
        "{ git commit -F -; } <<'EOF'\nfeat: add guard\nEOF",
        'git commit -F - < <(printf "feat: add guard")',
        "git commit -F - < msg.txt",
        "git commit -F - 0< msg.txt",
        "git commit -F - 3< msg.txt <&3",
        "exec 3< msg.txt; git commit -F - <&3",
        "git commit -F - <&-",
      ];
      for (const command of allowedCommands) {
        expect(evaluateUnconditionalAgentGitCommand(command, "posix"), command).toEqual({
          allowed: true,
        });
      }
    });

    it("keeps scope commit blocks ahead of the stdinCommit hint when commits are disabled", () => {
      const commitsBlockedPolicy: AgentGitTurnPolicy = {
        activeScopes: ["childThreads"],
        rules: {
          blockCommitsIn: ["childThreads"],
          blockPushIn: [],
          blockPullRequestsIn: [],
          blockForcePushIn: [],
          blockAiTrailers: false,
        },
      };
      expect(
        evaluateAgentGitCommand("git commit -q -F - < /dev/stdin", commitsBlockedPolicy, "posix"),
      ).toMatchObject({
        allowed: false,
        rule: "commits",
      });

      const permissivePolicy: AgentGitTurnPolicy = {
        activeScopes: ["chats"],
        rules: {
          blockCommitsIn: [],
          blockPushIn: [],
          blockPullRequestsIn: [],
          blockForcePushIn: [],
          blockAiTrailers: false,
        },
      };
      expect(
        evaluateAgentGitCommand("git commit -q -F - < /dev/stdin", permissivePolicy, "posix"),
      ).toMatchObject({
        allowed: false,
        rule: "stdinCommit",
      });
    });
  });
});

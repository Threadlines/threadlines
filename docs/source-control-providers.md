# Source control providers

Threadlines connects to Git hosting providers from the machine running the Threadlines server, and works with both Git and Jujutsu (`jj`) local repositories. You can browse and clone repositories, publish local repositories, open and review pull requests, and manage host credentials, per-project settings, and agent Git rules from **Settings > Source Control** or a connected computer's **Fleet** page.

## Supported hosts

| Host                                                                        | Browse, clone, publish | PR / MR preview & templates | PR review & diffs                              | PR linking & auto-fix      | Issues                    | Auth method                                |
| --------------------------------------------------------------------------- | ---------------------- | --------------------------- | ---------------------------------------------- | -------------------------- | ------------------------- | ------------------------------------------ |
| **GitHub** (`github.com` and GitHub Enterprise Server)                      | Yes                    | Yes                         | Full review, inline diffs, synced viewed files | Yes                        | Yes                       | `gh` CLI (in-app browser or token, or CLI) |
| **GitLab** (`gitlab.com` and self-hosted GitLab)                            | Yes                    | Yes                         | Full review, inline diffs, local viewed files  | Yes                        | Yes                       | `glab` CLI (in-app token or CLI)           |
| **Bitbucket Cloud** (`bitbucket.org`)                                       | Yes                    | Yes                         | Full review, inline diffs, local viewed files  | Yes (manual merge only)    | No (retired by Bitbucket) | In-app credentials or server env vars      |
| **Azure DevOps** (`dev.azure.com`, `visualstudio.com`, `ssh.dev.azure.com`) | Yes                    | Yes                         | Full review, inline diffs, local viewed files  | Yes (native auto-complete) | Yes (Azure Boards)        | `az` CLI (in-app browser or PAT, or CLI)   |
| **Gitea, Forgejo, and Codeberg** (`codeberg.org` and self-hosted HTTPS)     | Yes                    | Yes                         | Full review, inline diffs, local viewed files  | Yes (manual merge only)    | Yes                       | In-app personal access tokens or env vars  |

PR identities include provider, canonical hostname (including non-default ports for Gitea and Forgejo), repository, and number, so identically named repositories on different hosts stay separate.

## Signing in to hosts

Open **Settings > Source Control** to see installed tools, active accounts, and missing prerequisites. **GitHub** is always listed directly; other hosts that are not signed in, saved, or detected via an installed CLI sit under **Other providers**. Use the refresh button in the **Version control** header to rescan after installing a CLI or changing credentials in a terminal.

### GitHub and GitHub Enterprise Server

1. Install the GitHub CLI on the server machine:
   ```bash
   brew install gh
   ```
2. Open **Settings > Source Control**, find **GitHub**, and sign in with a browser device code, or click **Other host** (or **Add host**) to sign in with a personal access token or connect a GitHub Enterprise Server hostname.
3. Each configured host and account appears under **GitHub** with a **Sign out** button (accounts authenticated through environment variables such as `GH_TOKEN` are marked `Environment` and do not show **Sign out**). When multiple accounts are signed in on the same host (such as personal and work accounts on `github.com`), click **Use account** on an inactive row to switch the active `gh` account directly in Settings (requires GitHub CLI v2.81.0 or newer).

You can also run `gh auth login` (or `gh auth login --hostname <host>`), `gh auth switch`, or `gh auth logout` directly in a terminal on the server, then rescan in Settings.

### GitLab Cloud and self-hosted GitLab

1. Install the GitLab CLI on the server machine:
   ```bash
   brew install glab
   ```
2. Open **Settings > Source Control**, find **GitLab**, click **Sign in** (or **Add host**), enter `gitlab.com` or your self-hosted hostname, and paste a personal access token with `api` scope (use `read_api` only for read-only repository browsing and merge request viewing; creating merge requests and publishing repositories require `api`).
3. Threadlines verifies the token before updating `glab` so an invalid token does not replace a working sign-in. You can add multiple hosts and sign out per host from Settings (environment-variable tokens do not show **Sign out**).

CLI sign-in via `glab auth login` on the server also works.

### Bitbucket Cloud

Bitbucket Cloud uses the Bitbucket REST API directly and does not require a CLI tool. PR linking and PR auto-fix work with user API tokens; scoped workspace or repository access tokens still run failing-check auto-fix but skip comment-triggered auto-fix and automatic PR linking because they cannot read `/user`. Unattended auto-merge ("Merge when checks pass") is not offered on Bitbucket Cloud because its merge API cannot enforce an expected head commit SHA.

**In-app setup (recommended):**

1. Open **Settings > Source Control** and click **Configure** on **Bitbucket** (or **Update** if already connected).
2. Choose either **API token** (your Atlassian account email plus a Bitbucket API token with pull request and repository scopes, and `read:pipeline:bitbucket` and `write:pipeline:bitbucket` for the CI page) or **Access token** (a workspace or repository access token; if a repository access token cannot list workspaces, enter a private `workspace/repo` slug so Threadlines can verify it).
3. Threadlines verifies the credentials and stores them in the server's secret store. Use **Disconnect** on the same row to remove them.

**Headless server environment variables:**

Set these variables in the server environment instead of using the in-app form:

```bash
export THREADLINES_BITBUCKET_EMAIL="you@example.com"
export THREADLINES_BITBUCKET_API_TOKEN="your-token"
```

Or use a workspace or repository access token:

```bash
export THREADLINES_BITBUCKET_ACCESS_TOKEN="your-access-token"
```

Set `THREADLINES_BITBUCKET_API_BASE_URL` only if you route API requests through a custom endpoint. When `THREADLINES_BITBUCKET_ACCESS_TOKEN`, or both `THREADLINES_BITBUCKET_EMAIL` and `THREADLINES_BITBUCKET_API_TOKEN`, are set in the server environment, they take precedence over saved credentials and cannot be modified from Settings. Setting `THREADLINES_BITBUCKET_API_BASE_URL` alone still lets you manage credentials in Settings.

### Azure DevOps

1. Install the Azure CLI on the server machine:
   ```bash
   brew install azure-cli
   ```
2. Add the DevOps extension:
   ```bash
   az extension add --name azure-devops
   ```
3. Open **Settings > Source Control**, find **Azure DevOps**, and click **Sign in**:
   - **Browser (Microsoft Entra ID, recommended):** runs `az login --use-device-code --allow-no-subscriptions` and shows the device code and `microsoft.com/devicelogin` link (or `microsoft.com/deviceloginchina` for Azure China) in Settings. Unlocks repository browsing across organizations, pull requests, inline diffs, PR automation, and Azure Boards issues.
   - **Access token (organization PAT):** verifies your personal access token directly against `https://dev.azure.com/<org>` before saving it through `az devops login`. Stored using Azure CLI's credential store (OS keyring when available, or a local file fallback on systems without a keyring). Supports pull requests, Git actions, and browsing repositories in that organization; Azure Boards requires Microsoft Entra ID.
4. Use **Sign out** on an Entra ID row to run `az logout --username <account>` on that computer, or on an organization token row to run `az devops logout --organization <url>`. Environment-variable tokens (`AZURE_DEVOPS_EXT_PAT`) appear as `Environment` and take precedence over saved organization tokens.

CLI sign-in via `az login` or `az devops login` on the server also works; rescan in Settings afterward to refresh status.

Azure DevOps supports branch-policy build checks, PR status checks, automatic PR linking, and failing-check and review-comment auto-fix. Use Azure DevOps native auto-complete in the PR popover instead of server-side auto-merge.

### Gitea, Forgejo, and Codeberg

Gitea, Forgejo, and Codeberg use the Gitea/Forgejo REST API v1 directly over HTTPS and do not require the `tea` CLI. You can connect multiple instances (including `codeberg.org`, self-hosted domains, and custom HTTPS ports such as `git.example.com:8443`).

**In-app setup (recommended):**

1. Open **Settings > Source Control**, find **Gitea / Forgejo** under **Other providers** (or directly once signed in), and click **Sign in** (or **Add host**).
2. Enter the instance hostname (such as `codeberg.org` or `git.example.com:8443`) and paste a personal access token with `write:repository` and `write:issue` scopes (plus `read:user` to identify your account).
3. Threadlines verifies the token against `/api/v1/user` and stores it in the server's secret store. Each configured host appears with its own **Sign out** button.

**Headless server environment variables:**

Set these variables in the server environment to add a read-only environment-managed host:

```bash
export THREADLINES_GITEA_HOST="codeberg.org"
export THREADLINES_GITEA_TOKEN="your-personal-access-token"
```

Environment-managed hosts appear with an `Environment` badge and do not show **Sign out**, while additional saved hosts can still be added or removed in Settings.

Gitea, Forgejo, and Codeberg support PR browsing, inline diffs, inline review comments, verdicts, conversation comment editing, emoji reactions, reviewer requests, branch updates, merging with head-commit guards, automatic PR linking, and failing-check and review-comment auto-fix. Inline thread replies, thread resolution, draft toggling, and server-side auto-merge are omitted because Gitea REST API v1 does not expose safe, consistent endpoints for them across instances.

Gitea, Forgejo, and Codeberg also support the **Issues** page across maintained repositories, authored and assigned views, search, filters, unread workspace dots, issue creation and editing, comments, comment editing, emoji reactions, repository and organization labels, assignees, close and reopen, and starting threads (with automatic repository cloning when not yet local). Close reasons (`completed` vs `not-planned`) are omitted because Gitea REST API v1 does not distinguish close reasons.

## Jujutsu (`jj`) local repositories

Threadlines supports Jujutsu (`jj` v0.22+) for pure `.jj` repositories, secondary `jj` workspaces, and colocated `.jj` + `.git` repositories backed by a Git store.

- **Automatic detection and override.** Pure `.jj` repositories, secondary `.jj` workspaces, and colocated `.jj` + `.git` repositories route to Jujutsu automatically when `jj` is installed. If `jj` is missing from `PATH` on a colocated checkout (and no custom **Jujutsu binary path** is configured), Threadlines falls back to Git. To pin a repository to Git or Jujutsu explicitly, create `.threadlines/vcs.json` at the repository root with `{ "vcs": { "kind": "git" } }` or `{ "vcs": { "kind": "jj" } }`.
- **Tool status and installation.** **Settings > Source Control > Version control** shows Jujutsu status, version, one-click install via Homebrew (`brew install jj`) or WinGet (`winget install jj-vcs.jj`), and an optional **Jujutsu binary path** override.
- **New projects.** When `jj` is installed on the server, **Add Project > New project** and the empty-folder Source tab let you initialize a new colocated Jujutsu repository alongside Git.
- **Working-copy model.** Jujutsu automatically tracks working-copy edits with no staging area or stash list. The Source tab and Diff panel hide stage, unstage, stash, commit-hook bypass, Git tag creation, and worktree handoff actions on Jujutsu repositories, display change IDs and working-copy (`@`), empty, immutable, and conflict indicators in the graph, and use bookmarks and workspaces in place of branches and worktrees.
- **Push and delete safety.** Ordinary pushes verify fast-forward ancestry before running `jj git push`, force-with-lease verifies the live remote bookmark SHA, and local bookmark deletion untracks tracked remote bookmarks before deleting locally so remote bookmarks are not deleted.
- **Checkpoints.** Turn checkpoints and reverts write to isolated temporary index files inside the backing Git store without modifying `.git/index` or `.git/HEAD`, and preserve unresolved Jujutsu conflicts via `jj restore --from`.

## Day-to-day workflows

- **Add or publish projects.** Open the command palette (`Cmd/Ctrl + K`) and run **Add Project** to browse repositories on any connected host, clone by slug or URL, or paste any Git URL. For a local Git repository without a remote, use **Publish Repository** to create the hosted repository, add `origin`, and push.
- **Create pull requests with a preview.** **New PR** in the Source tab opens a preview dialog before pushing or creating the request. You can edit the generated title and body, pick from repository templates (`.github/`, `.gitlab/merge_request_templates/`, `.azuredevops/pull_request_template.md`, `.gitea/`, `.forgejo/`, or Bitbucket Cloud's `.bitbucket/pull_request_template.md` from the source branch with fallback to the target branch, plus `.bitbucket/`, root, and `docs/` template choices in Threadlines; Bitbucket's web-only repository default description setting has no public REST API), confirm the target branch, and toggle **Draft** (remembered per repository). **Repository conventions** writing style samples recent merged PRs or MRs across all five hosts.
- **Review code.** Open the **Pull Requests** view to browse and review PRs across projects. Use **Review changes** or right-click a commit in the Source tab to start a review thread with any enabled provider and model, or set a standing reviewer under **Default code review agent**.

## CI runs and failure alerts

The **CI** page shows CI runs from your projects on every connected computer, from every supported host. It uses the same sign-in as pull requests: `gh`, `glab` or `az` on each computer, or the token saved for Bitbucket, Gitea, Forgejo or Codeberg. A Bitbucket token also needs the scopes `read:pipeline:bitbucket` and `write:pipeline:bitbucket`.

- **Runs.** Open a run to see its jobs, their current steps, and the logs of finished steps. A job's log is available once that job finishes. GitLab and Bitbucket list no steps inside a job, so a job there opens on its log.
- **Actions.** With write access to the repository, you can start a workflow by hand, cancel a run, and re-run its failed jobs or all of them. What a host doesn't let other apps do is left out:

| Host                                  | What the page shows                       | Start by hand                                         | Cancel          | Re-run failed jobs | Re-run all jobs |
| ------------------------------------- | ----------------------------------------- | ----------------------------------------------------- | --------------- | ------------------ | --------------- |
| **GitHub**                            | Actions runs                              | Workflows with a `workflow_dispatch` trigger          | Yes             | Yes                | Yes             |
| **GitLab**                            | Pipelines                                 | A pipeline on any branch or tag                       | Yes             | Yes                | No              |
| **Azure DevOps**                      | Pipeline runs of the repository           | Any enabled pipeline of the repository                | Yes             | Yes                | No              |
| **Bitbucket Cloud**                   | Pipelines                                 | Pipelines under `custom` in `bitbucket-pipelines.yml` | Yes             | No                 | No              |
| **Gitea** 1.25 or later               | Actions runs                              | Workflows with a `workflow_dispatch` trigger          | From Gitea 28   | From Gitea 1.26    | From Gitea 1.26 |
| **Forgejo** 15 or later, **Codeberg** | Actions runs, jobs from 16, steps from 17 | Workflows with a `workflow_dispatch` trigger          | From Forgejo 16 | No                 | From Forgejo 17 |

- **Failure alerts.** Threadlines alerts you when a workflow goes from passing to failing on the default branch or in a release, and at most once every 12 hours while it keeps failing. Each repository has its own switch on the CI page, on by default only for repositories you administer. The choice applies to all your connected computers. Pull request and merge queue runs do not alert.

## Per-project overrides and Fleet management

- **Per-project overrides.** Use the scope picker at the top of the three Code tabs (**Source Control**, **Commits & pull requests** and **Worktrees**) to switch from computer defaults to an individual project. Projects inherit computer defaults for commits, branch naming, worktree base branch, PR automation, writing style, and Agent Git rules until you override a field. Reset individual overrides or click **Reset all** to inherit everything again.
- **Automatic worktree cleanup.** Computer defaults in **Settings > Worktrees** include an opt-in **Clean up unused worktrees** retention window (default **Off**) and a **Delete merged branches during cleanup** toggle. Automatic cleanup only removes Threadlines-managed worktrees that are inactive past the threshold, have no live or archived threads, open terminals, or active processes, have no uncommitted or ignored files, and sit on a branch already merged into the default branch. **Clear packages and build files** (on for new installs, off for installs from before it) lets cleanup also remove worktrees whose only ignored files are installed packages, build files or tool caches. Any other ignored file, such as `.env`, still keeps the worktree. While either automatic cleanup is on, the switch also clears packages, build files and tool caches inside worktrees that stay, once they have been idle for 7 days and have no uncommitted or untracked files. The checkout, its branch and every other file stay. The same switch applies to **Thread worktrees**, which clears idle threads' worktrees and restores them on the next message. Use **Preview** in Settings to inspect eligible worktrees and confirm an immediate cleanup, or use **Clean up worktrees** in a repository's branch menu for manual cleanup and recovery snapshots.
- **Fleet computers.** When multiple computers are connected, the same scope picker lets you inspect and edit tools, host sign-ins, computer defaults, and per-project overrides for any connected computer. Each computer's **Fleet** page also shows its Source Control status, sign-ins, and computer defaults. Offline or syncing computers stay read-only until connected with a current settings snapshot.

## Agent Git rules

**Settings > Commits & pull requests > Agent Git rules** restricts what agents can run for commits, pushes, pull requests, force-pushes, and AI co-author trailers across both Git (`git`) and Jujutsu (`jj`) commands (`jj commit`, `jj ci`, `jj describe`, `jj new`, `jj squash`, `jj split`, `jj metaedit`, `jj git push`, and `jj gerrit upload`). Because `jj git push` can overwrite a rewritten remote bookmark without a `--force` flag, blocking either **Agent pushes** or **Agent force-pushes** blocks non-dry-run `jj git push`. You can set computer defaults and per-project overrides. **Agent commits**, **Agent pushes**, **Agent pull requests**, and **Agent force-pushes** can each be blocked per run scope:

- **Interactive chats** (normal threads you chat in)
- **Child threads** (spawned agent threads)
- **`/goal` runs** (autonomous goal loops)
- **Scheduled tasks** (timed or event-triggered tasks)

**Block AI co-author trailers** is a single switch that applies across all agent runs for that computer or project.

When scopes overlap, such as a `/goal` inside a child thread, any matching block applies. Rules never block your own buttons in the Source tab, and PR auto-fix runs follow the thread's active rules.

Enforcement boundaries depend on the agent runtime:

- **Claude Code and Pi** enforce direct visible commands in tool hooks across all access levels. Claude Code also disables its native attribution settings when AI co-author trailers are blocked.
- **Codex, OpenCode, and ACP agents** enforce rules when asking Threadlines for command approval. Commands that bypass approval (such as Full access or existing session grants) are not intercepted by hooks.
- **All providers** receive the active rules in turn instructions.
- Indirect shell scripts and external body files (such as `--body-file`) are not statically inspected.

## Requirements and troubleshooting

- **Git is required (Jujutsu is optional).** Threadlines uses `git` on the server machine for local Git repositories and as the backing store for Jujutsu checkpoints. Set a custom absolute executable path under **Git binary path** or **Jujutsu binary path** in **Settings > Source Control** if `git` or `jj` is not on the server's `PATH`.
- **Server-side authentication.** Credentials live on each computer running the Threadlines server, not in the browser or phone app.
- **Provider shows "Not authenticated".** Sign in from **Settings > Source Control** (or run `gh auth login`, `glab auth login`, or `az login` on the server) and rescan in Settings.
- **Bitbucket or Gitea/Forgejo shows environment-managed credentials.** Update or unset `THREADLINES_BITBUCKET_ACCESS_TOKEN` (or `THREADLINES_BITBUCKET_EMAIL` and `THREADLINES_BITBUCKET_API_TOKEN`) or `THREADLINES_GITEA_HOST` and `THREADLINES_GITEA_TOKEN` on the server and restart Threadlines if you want to manage that host in Settings instead.
- **Self-hosted Gitea or Forgejo remote is not detected automatically.** Add the exact HTTPS host (including any non-default port) under **Settings > Source Control > Gitea / Forgejo**. Threadlines matches unknown Git remotes against your configured Gitea/Forgejo hosts and refuses plain HTTP or redirected API calls.
- **Cannot push or clone over the expected protocol.** Check **Preferred remote protocol** (`Match host CLI`, `SSH`, or `HTTPS`) in **Settings > Source Control** and verify that your SSH key or HTTPS credential helper is configured on the server.

Provider CLI documentation:

- [GitHub CLI](https://cli.github.com/)
- [GitLab CLI](https://gitlab.com/gitlab-org/cli)
- [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/)
- [Jujutsu (`jj`)](https://docs.jj-vcs.dev/latest/install-and-setup/)

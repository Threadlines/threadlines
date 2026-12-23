# CI page

A destination beside Pull Requests and Issues that shows GitHub Actions runs with
live steps, starts workflows, reads the log of a failed step, and tells the user when
main, a nightly or a release fails. Will asked for it so he can stop opening
github.com to follow a run or start a nightly. GitHub (and GitHub Enterprise) only for
now; the server side sits behind a provider so GitLab and others can follow.

## What the user can do

1. See runs from every GitHub project on every connected computer, newest first, with
   what is running at the top. Tabs: All, Pull requests, Main and releases. A project
   filter when there is more than one repository.
2. Open a run: each job, its current step, timers, and the failed step's log.
3. Cancel a run, re-run failed jobs, re-run all jobs, open it on GitHub.
4. Run a workflow: every workflow with a `workflow_dispatch` trigger, with a form made
   from its own inputs (choice, boolean, string, number, environment) and a branch.
   Afterwards the new run opens.
5. Hand a failed job to an agent: a draft in a new thread with the run, the step and
   the end of the log, quoted as untrusted text. Nothing is sent.
6. Open a failed check inside a pull request and read the same steps and log there.
7. Get told when main or a release fails: a phone alert (the phone's existing "failed"
   switch), a notice in the app, a system notification while nobody is looking, and a
   dot on the CI button until it is seen or fixed.

## Facts checked against GitHub

- A run's jobs list carries every step with its live status. A job's log is a 404 until
  that job finishes, also while the rest of the run goes on. So a running job shows its
  step and timer, never live output.
- Listing 100 runs is 1.36 MB; `gh api --jq` cuts it to 59 KB before it reaches us.
- A job shows up in the list once the jobs it needs are done, so the total grows during a run.
- Job logs honor `Range: bytes=a-b` but ignore a suffix range (`bytes=-n`). Every line
  starts with a UTC time. gh 2.97+ refuses to print escape codes without
  `--allow-escape-sequences`; older versions don't know that flag.
- `POST .../dispatches` with `return_run_details: true` answers 200 with
  `workflow_run_id` (since February 2026). Older Enterprise servers answer 204 with
  nothing. The page then says it started and shows the list: guessing the newest run could
  open, and offer to cancel, someone else's.
- One GraphQL read returns every workflow file, the default branch and the environments.

## Server

`apps/server/src/ci/`

- `CiProvider.ts`: the interface a host implements and `CiProviderError`.
- `GitHubCiProvider.ts`: everything through `GitHubCli.execute`. JSON reads use `--jq`; the
  job log is plain text and takes its own path.
- `gitHubCi.ts`: decoding, run kinds, workflow file parsing. `ciLog.ts`: the log of a step.
- `CiService.ts`: resolves a project to its GitHub remote (as PullRequestService does),
  short shared caches, and the calls behind the RPCs.
- `CiFailureAlerts.ts`, `CiFailureStore.ts`, `ciFailureRules.ts`: failures, below.

RPCs: `ci.repositories`, `ci.runs`, `ci.run`, `ci.jobLog`, `ci.workflows`, `ci.dispatch`,
`ci.runAction`, `ci.subscribeAlerts`, `ci.updateAlerts`. Capability `ci` on the environment
descriptor, so clients skip older servers.

Which repository a call reaches:

- Reads take a project plus a repository on that project's host, because a pull request can
  be in someone else's repository. The run id is always looked up inside the repository
  that was named, so GitHub refuses an id from another one.
- Starting a workflow, cancel and re-run are stricter: the repository must be the project's
  own remote as the server resolves it at that moment. Anything else is refused before a
  request is made.

Run kinds, decided on the server: `pull-request`, `merge-queue` (branch
`gh-readonly-queue/...`), `main` (default branch), `release` (a release event, a version tag,
or a `release/...` or `hotfix/...` branch), `other`.

The Pull requests and the Main and releases tabs ask GitHub for the events that belong
there, and also read the newest runs of every kind: GitHub cannot filter by all of them.

The run list says how far a live run is and which step a failed one stopped at. That
takes one jobs read for each live run and each of the newest failed ones. Jobs are kept
once the whole run is finished. Before that a job list can still grow, also when every job
in it is done.

A log longer than 2 MB is read from its end by an explicit byte range, so a noisy install
step cannot push the failure out of what we read. When the step asked for is before that
part, the page says so and links to GitHub.

Error text on screen is GitHub's own answer or a fixed sentence. What `gh` prints otherwise
can hold a command, a folder or an address, so it goes to the server log only.

When any sign-in changes, every cache here is dropped and reads still in flight are not
kept. Clients drop their `ci` queries on the same signal they already use for pull
requests. Recorded failures stay, because the change may have been about another host. They
are shown and sent again once the account has read access to their repository, and the same
holds after a restart. When GitHub answers that a repository is missing or forbidden, what
is recorded about it is deleted. The user's switch stays.

## Requests (GitHub allows 5,000 an hour, shared with `gh`)

- The page reads each repository on its own: every 10 s while one of its runs is live, 60 s
  otherwise, nothing while the window is hidden. Both stretch with the number of
  repositories, and a repository without a recent run is read every 5 minutes.
- An open live run is read every 6 s.
- The server counts every CI request over the last hour, per host, and keeps answers longer
  as the count grows (8 s, then 30 s above 1,000, then 90 s above 2,000), whatever clients
  ask for. Above 2,500 the lists load without steps and the failure watcher waits. After a
  rate limit it stops asking for 5 minutes and says so.
- Failure watching: usually 2 requests per watched repository every 3 minutes, only while a
  phone is registered or a client is connected. One look can add a read for each counted run
  that has not ended and left the list (10 at most), each failure still open that left it (5),
  each new failed run's jobs (5), each workflow with an old run that failed again (5, or all
  of them on the first look), and a second list of failures when the first one is full. The
  interval stretches past 15 repositories, so turning one more on always works.

## Failure alerts

- Watched by default: repositories the user administers. Others are off, so opening a
  big open source project does not send alerts about its main branch. One switch per
  repository on the CI page.
- What counts: runs that end in failure, timeout or startup failure on the default
  branch or in a release, started by push, schedule, workflow_dispatch,
  repository_dispatch, workflow_run, release or deployment. Pull request and merge queue
  runs already have their own handling. Runs started by an issue, a comment or a label
  never alert, nor do GitHub's own `dynamic` runs.
- Failures are followed per repository, workflow, branch and title. The title matters
  because one workflow can do two jobs: Desktop Release runs both the nightly and the
  stable release on main, and only the title tells them apart. Version numbers and dates
  in a title count as the same, all releases of one workflow share a branch, and a push's
  title is left out because it is the commit message.
- One alert when that goes from passing to failing. While it stays broken there is no new
  alert for 12 hours. A newer passing run, or a re-run that passes, clears it.
- Catching up: each repository keeps where its last complete look ended. After sleep or a
  restart the watcher lists the runs created since then (at most 24 hours and 1,000 runs).
  Three things are not in that list and are read apart: runs that had not ended at the last
  look (the 50 newest are remembered), failures still open, and older runs that failed since.
  GitHub's list of failures supplies the last kind. Before one of those counts, its workflow's
  newer runs are read when a pass may have been missed. The first look at a repository does
  the same and only records what is already broken.
- Not seen: an older run that was started again and timed out, when no look saw it running.
  GitHub's list of failures leaves timeouts out.
- Kept in SQLite, and written before anything is sent. A failure's row says whether the
  phone alert is still owed and to which phones, so a restart neither loses nor repeats it.
  A send that fails is tried again on the next looks, for two hours after the failure. A
  failure announced before a restart is listed afterwards without a new notice in the app.
- Phone: `PushAlerts.sendNotice`, beside the thread alerts, with the same sealing, relay,
  quiet-at-a-computer rule and per-project mute. Only for failures under two hours old: a
  second computer that wakes later would otherwise buzz the phone again for the same run.
  In the app an older one still shows as unread. The alert opens the run, or just the app
  on a phone whose version has no CI page yet (`opensCi` in its registration).
- Several computers: the failure id is the same everywhere (host, repository, run and
  attempt), so a client shows it once. A phone keeps the ids of the failures it showed for 3
  hours, so the same alert from a second computer makes no sound. The client passes "seen"
  and the newest choice for each switch on to computers that missed them, including one that
  comes back later.

## Web

- Route `/ci` with an optional `/<host>/<owner>/<repo>/<run>` tail. List and detail side by
  side, detail over the list on a phone, as Pull Requests does.
- Files under `apps/web/src/components/ci/`. `CiJobs` (jobs, steps, log) is shared with the
  pull request panel.
- Quiet passing runs fold into one line: under a minute, not started by hand, and either not
  about code (an issue, a comment, a schedule) or much shorter than that workflow usually
  takes, which means it had nothing to do.
- Timers count from the server's reading, so a wrong clock on the phone does not show.
- The page and the alert code load lazily: main sits near the 920,000 B startup budget.

## Not in this version

GitLab, Bitbucket, Azure DevOps and Gitea pipelines; artifacts; approving a deployment
(the run says it waits, with a link); live log output.

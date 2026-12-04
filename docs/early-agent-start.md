# Starting agents while you type

Typing in a thread whose agent has stopped starts that agent in the
background, so the message goes to an agent that is already running. Agents
stop after 30 minutes idle, and when the app restarts. Starting one again
(spawning its process, loading its tools, reopening its conversation) is most
of the extra wait on the first message after that.

Settings → Threads → **Start agents while you type** turns it off. It is on
by default.

## What starts early

- **Two warm-up tiers:**
  - **Standby on focus or thread/project creation (`orchestration.warmUpStandby`).**
    Focusing an empty composer, opening a brand-new thread, or creating a
    project warms only zero-session standby processes, shared servers, metadata,
    and the git scratch index. It never starts a provider conversation on disk
    or calls `startEarlySession`.
  - **Full early start while typing (`orchestration.warmUpTurn`).** Once you
    type, providers with `earlySessionStart` start or reopen the session in the
    background; providers without it (and brand-new drafts) warm standby and
    prefetch worktree base refs.
- **Only where the message would plainly start or resume the same agent.**
  Never a hand-over to another provider or account (even one sharing a
  continuation key), never a fork, never over a running agent, and never while
  a turn is running or about to start.
- **Never with a goal running.** Resuming such a session can go on with the
  goal by itself.
- **Only on providers that allow it** (`earlySessionStart` in the adapter's
  capabilities):
  - **Full early start (`"supported"`):** Claude, Codex, fx, and Cursor (fresh
    and resumed early sessions; Cursor defers config writes until Send so an
    abandoned draft never changes `~/.cursor/cli-config.json`, and ACP early
    sessions never auto-approve unsolicited requests before the first turn).
  - **Resume-only early start (`"resume-only"`):** Antigravity, Grok, OpenCode
    (same directory only), and Pi (same directory only, with fail-fast on
    startup dialogs). These only start early when reopening an existing
    conversation with a usable resume cursor, never creating a blank session.
  - **Standby pre-warm (no session created on disk):** OpenCode (server and
    catalogs), Muse Code (pooled `muse serve` + `initialize` + `account/read`,
    reusable across threads and worktrees), and built-in ACP drivers (fx and
    Grok process-pooled on non-WSL hosts, Cursor cwd-pooled, Antigravity
    thread-scoped: process spawn + `initialize` + `authenticate`, before
    `session/new`). Community ACP agents are never started speculatively.
- **Only the conversation it would reopen.** An early start resumes the
  thread's conversation exactly or fails (`resumePolicy: "required"`). If the
  provider lost it, starting fresh is left to the message's own start, which
  says so in the thread.
- **Only the agent and mode the message would go to**, picked the way sending
  picks it, Rooms switch and Plan mode included. Switching mode or model while
  typing replaces a waiting early session or mismatched standby.
- **At most 2 at a time** on one server across waiting early sessions and
  process-holding standbys combined.

## While it waits

An early agent isn't the thread's until something uses it: a message, a goal,
a review, voice, a compaction, a rollback. Until then:

- **The thread shows nothing of it.** Its events are withheld from every
  part of the server that reads them (the thread, checkpoints, sleep), so no
  "Starting" pulse, no status change, and no rows from its start-up hooks.
  Its warnings are held and shown once it is used.
- **It stops 3 minutes after the typing stops.** The composer renews it about
  once a minute while you keep typing, and asks again for each new message.
- **If it starts work or asks something on its own** (a Claude start-up hook
  that hands it a first message, or an MCP server that asks a question at
  start), it is stopped at once. Nothing in that checkout starts early again
  on that provider account until the server restarts (including standby).

When a message arrives while the agent is still starting, the message waits
for that start instead of starting a second one. The other way round, typing
while the agent is being started or brought back some other way starts
nothing more: one start per agent at a time.

## Server pieces

- `ProviderCommandReactor.warmUpStandby` (RPC `orchestration.warmUpStandby`)
  warms the git scratch index and `ProviderService.warmUpStandby` on empty
  composer focus and new thread creation, never creating a session on disk.
- `ProviderCommandReactor.warmUp` (RPC `orchestration.warmUpTurn`) decides
  whether a full early start applies while typing, in the thread's worker, and
  asks `ProviderService.startEarlySession` (falling back to standby when early
  start is unsupported).
- `ProviderService` keeps the early sessions (`provider/earlySessions.ts`) and
  enforces the shared 2-slot cap across waiting early sessions and
  process-holding standbys. It reserves a slot when asked, starts the session
  in the background, and makes it the thread's on first use
  (`adoptEarlySession`). It also stops unused ones, and marks a fresh one
  `earlyUnused` in its binding so a later start never tries to resume a
  conversation nobody used. Its event stream withholds an early session's
  events, holds its warnings until adoption, and abandons one that works alone.

The composer side lives in `packages/client-runtime/src/agentWarmUp.ts`.

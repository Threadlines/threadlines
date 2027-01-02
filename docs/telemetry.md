# Telemetry

Threadlines can send anonymous usage analytics to PostHog when usage analytics
are enabled in Settings or with `THREADLINES_TELEMETRY_ENABLED=true`.

Usage analytics are on by default in official builds and can be disabled from
Settings.

## What We Collect

Threadlines sends product and reliability events such as:

- app/server startup heartbeat;
- in the desktop app, how long its background service took to answer after
  the app started it, in milliseconds, how much of that went to each step
  (loading its code, opening the database, reading the list of projects and
  chats, and everything else), whether this version had saved compiled code yet
  (it has none on its first start), whether the database had been written since
  the computer restarted, how many tries that took, whether it
  outlasted the readiness deadline, whether the database-update status window
  appeared, how many database migrations ran, their total duration, and the
  slowest migration's numeric id and duration; and if the background service
  fails to start, the failure kind, attempts, exit code, reason, and the last
  2,000 characters of startup output (with your home folder path and common
  credential shapes scrubbed out first);
- whether each coding agent (Codex, Claude, and the other supported agents) is
  turned on, installed, and signed in (yes, no, or unknown), and whether its
  startup check timed out. Community agents are answered together, as whether
  any of them is, without saying which. This is sent once the startup checks
  finish and again when an answer changes;
- what the start screen shows you (`setup.step_shown`): `agents` until an agent
  is ready, then `folder` (projects and the first message). With it: whether this
  is the first run, whether we found any agents, whether any are ready, whether
  some were still being checked, and, on `folder`, whether there was a project to
  pick. When you start a thread or chat from it (`setup.finished`), we record
  whether this is the first run (`isFirstRun`), whether you chose `folder` or
  `general_chat`, whether an agent was ready from the start (`connectSkipped`),
  how you started (`suggestion`, `typed` or `none`), which suggestion you picked,
  if any, and where a chosen project came from (`launch_folder`, `threadlines`,
  `agent_history` or `picked`). When you click "Set up later"
  (`setup.dismissed`), we record whether you were on `agents` or `folder`. These
  events exclude folder paths, project names, accounts and anything you typed.
  Recent projects from Claude Code and Codex history are read on your computer
  and are not sent;
- how far you get in your first chat, until you have sent one message: that it
  was shown (`first_chat.shown`, with `folder` or `general_chat` and whether an
  agent was `ready`, still `checking`, or `none`), that you started typing
  (`first_chat.typing_started`), which suggested message you
  clicked (`first_chat.suggestion_clicked`), that a message was held because its
  agent isn't installed or signed in, and whether another agent was ready
  (`first_chat.message_held`), and that a message couldn't be sent
  (`first_chat.message_failed`). Never what you typed or the error text;
- which first steps a new install takes, for two weeks after its first message:
  that a next step was shown under an answer (`next_steps.shown`, with whether it
  had a follow-up and whether it could `ask` a second agent, `add` one, or
  `none`) and what you clicked (`next_steps.clicked`: `follow_up`, `ask_agent`,
  `add_agent` or `close`), which item of the Getting started list you finished
  (`next_steps.list_step_done`: `answer`, `second_agent`, `another_thread` or
  `phone`) or that you closed the list (`next_steps.list_closed`), and on a later
  day, that "Pick up where you left off" was shown (`pick_up.shown`, with how many
  threads it listed) and which button you clicked there, on the "What changed"
  suggestion or on the morning tip (`pick_up.clicked`: `reply`, `review`,
  `continue`, `open`, `what_changed`, `set_up_schedule` or `close_schedule`).
  Never a thread's title, a message, or the name of an agent or project;
- What's new: when the notice after an update is shown
  (`whats_new.notice_shown`), when the What's new window opens
  (`whats_new.opened`) and from where (`notice`, `settings`,
  `command_palette`, `menu` or `update_card`), and when "Show me" is clicked on a feature
  (`whats_new.show_me_clicked`), with the release and the name of the page,
  command or demo it opens, from the app's own list;
- when a community agent (one from the open ACP registry) is installed or
  removed, with its public registry id and version;
- when an agent runtime is installed, updated, or repaired from Settings, with
  the resolved agent kind (and public registry id for community agents),
  action, outcome status, and duration in milliseconds (never command output);
- when an agent outside Threadlines (one you approve under Settings,
  Connections, Agents) or an always-on assistant connects (or an assistant key
  is created): which known kind it is (`claude-code`, `codex`, `gemini-cli`,
  `cursor`, `threadlines-command`, `grok-bot`, `chatgpt`, `claude`, `muse`, or
  `other`, never the name it gave), how it signed in, and whether it may only
  see threads or also start them;
- provider session start, stop, and recovery, with how long the agent took to
  start in milliseconds and whether resuming the prior conversation failed and
  had to fall back to history re-seeding;
- turn sent (including whether it ran in the main lane, as a room side answer,
  or as an independent room review, how many active agents are in the room,
  plus the client device kind such as `phone`, `tablet`, or `computer`,
  optional `here`/`elsewhere` place, and allowlisted OS platform, never the
  device name), steered (with the same optional client device kind, place, and
  allowlisted OS platform), interrupted, native code review started, and
  compact-requested events;
- room side-answer settlements (outcome and whether they hit the 30-minute
  limit), multi-agent council review starts (number of reviewers), and room
  membership changes when an agent joins a room (at thread creation, added
  later, or promoted from a guest reviewer, with the resulting room agent
  count, agent kind, and sanitized model, never agent handles or custom account
  names, and never replayed agents on a moved thread) or leaves a room (with
  the resulting room agent count);
- once a day (and when the server stops), tokens processed through Threadlines
  by agent kind (plus public registry id for community agents) and sanitized
  model, split into total, uncached input, cached input, cache creation,
  output, and reasoning tokens. Only work run through Threadlines is counted,
  never external CLI sessions or prompt contents;
- automatic recovery and wait events: how many interrupted turns were picked up
  after a restart (and whether restart continuation is on), when a paused
  usage-limit turn continues automatically (and whether it reset early), and
  when a thread goal pauses or resumes for a wait;
- thread goal events when a goal is set (with its status), cleared, or paused
  on stop, never the goal's text;
- Connect a device and Fleet link events: when a device or linked computer
  finishes pairing (`grant`, pairing method, allowlisted device kind, and
  allowlisted OS platform), once a day how many authenticated device or
  linked-computer connections opened (by `grant`, allowlisted device kind and OS
  platform, and `direct` vs `relay` route), once a day (and when the server
  stops) relay frame counts, awake seconds, event task delivery counts, usage
  bucket, configured limits, and whether the default relay was used, plus once
  per UTC day when relay usage crosses 50%, 80%, or 100% of the daily frame
  allowance or hits a daily limit (`host_daily`, `relay_busy`, or
  `hooks_daily`), when an outbound Fleet computer link is created (whether its
  end-to-end check succeeded and its allowlisted remote OS platform), when a link
  is removed (`fleet.link.removed`: its direction, whether this computer or the
  other one removed it, how long it had lasted as `under_1h`, `under_1d`,
  `under_7d` or `7d_plus`, and whether the other computer had confirmed), when a
  link's permissions change (`fleet.link.access_changed`: only the new value of
  each one that changed, such as `allowed`, `ask` or `off`), once a day
  how many cross-computer Fleet thread starts, sends, and Ask-first approval
  decisions were handled by outcome, and once a day how many times the Fleet
  screen was opened by client device kind and place (never route paths, device
  names, computer names, relay addresses, host/device ids, project names, or
  thread titles);
- Fleet before and after linking: once per app open, that the Fleet page was
  shown with no other computer on it (`fleet.empty.shown`: whether a phone is
  connected and whether connecting one was offered) and which button you clicked
  there (`fleet.empty.clicked`: `connect_phone`, `connect_computer` or
  `copy_download`); how the question about linking a newly connected computer
  ended (`fleet.link_step.ended`: `linked`, `failed`, `not_now`, `closed`,
  `closed_while_connecting`, `closed_while_linking`, `too_old` or `not_asked`);
  and what you picked once they were linked (`fleet.linked.clicked`:
  `move_threads`, `new_thread` or `add_project`). These come only from the app on
  the computer itself, not from a phone or the hosted app. Never a computer's,
  device's or project's name;
- updates made through Fleet: when one is scheduled for when the computer is idle
  (`fleet.update.scheduled`: `app` or `agent`, and for how many hours), when a
  computer restarts for an app update (`fleet.update.restarting`: now or when
  idle, and whether it was forced past running work), and how each update ended
  (`fleet.update.finished`: `updated`, `failed`, `refused`, `unconfirmed`,
  `canceled`, `expired`, `revoked` or `changed`). An agent updated with its own
  Update now button is counted only with the agent installs and updates above.
  Never the agent, the computer or an error message;
- disk space cleared: from the Storage page (`storage.cleared`: which of its
  fixed kinds of storage, how many were cleared, skipped or failed, and the
  megabytes freed) and by the size limit on build files
  (`storage.limit.cleared`: how many worktrees and the megabytes freed). Never a
  path, project or branch name;
- thread moves between linked computers when a move finishes or aborts:
  outcome, abort code if aborted, whether it was a room, family, batch, or
  queued move, whether live work was interrupted, whether a parent link or
  child threads were kept/adopted, and duration in milliseconds (never computer
  names, thread titles, or paths);
- device simulator sessions when opened or when opening fails: platform (`ios`
  or `android`), whether a person or agent opened it, whether Threadlines
  booted it, whether it is a physical device, error kind on failure, and
  duration in milliseconds; plus once a day, how many agent device and computer
  tool calls succeeded, failed, or hit schema validation errors (by tool), and
  how many times the device shell guard redirected a windowed emulator or
  Simulator.app launch (by launch kind and provider, never command text or
  paths);
- secret requests when settled (outcome and destination kind, never key names,
  paths, or values); plus once a day, how many watched-key redactions the
  secret scrubber performed in agent output (counted per distinct watched key
  per scrubbed event or text), by surface (never which key);
- once a day, how many server freezes (2 seconds or longer) occurred, by cause
  (`busy`, `overloaded`, or `unknown`), duration bucket (`2-5s`, `5-15s`, or
  `15s+`), and whether database calls held the loop (never running program
  names or paths);
- who a sent message came from, as one of a few kinds: a person using
  Threadlines, another agent in the same room, another thread's agent, an
  agent outside Threadlines, a scheduled or event task, or Threadlines on its
  own (such as continuing after a usage limit). Never who the person is;
- when Threadlines sends a message again by itself because the agent's sign-in
  went stale in that chat (it restarts the agent first), with the agent and
  model;
- how long a sent message waited, in milliseconds, before Threadlines handed it
  to the agent and before the agent's first output, how much of the first wait
  went to each step (waiting behind the chat's earlier work, getting the agent
  ready, saving the code snapshot), whether that snapshot failed to save, how
  long the agent then took to accept the message, whether the agent had to
  start up for it, and whether it was started early while you typed. When it
  was started for the message or early, also how long that start took and what
  kind of start it was (a new conversation, an existing one reopened, or a
  switch from another agent). It also carries the kind of sender (as above),
  whether it was the chat's own reply, a side answer or a side review, how many
  agents share the chat, and how many messages the chat had;
- when an agent started early while you typed went unused and was stopped, with
  why (you stopped typing, or it started work or asked something on its own)
  and how long it had been running;
- selected model family and sanitized model slug for provider turns. A model
  name is reported only when it matches a known public model shape using public
  words, or appears verbatim in the pinned public model catalog shipped with
  Threadlines (`deepseek-v4-pro`, `kimi-k3`, `glm-5.3`, `qwen3.8-max`,
  `big-pickle`). One sent through a well-known provider
  (`google/gemini-2.5-pro`, `openrouter/anthropic/claude-sonnet-4.5`,
  `moonshotai/kimi-k3`) is reported without the provider part, and known option
  suffixes (`[1m]`, `[reasoning=high]`, `:free`, `:batch`) are stripped. Models
  behind private gateways, Azure deployments (outside Pi's own built-in list),
  or custom user-named models are reported only as `custom`;
- for a community agent added from the ACP registry, its public registry id
  (such as `pi-acp`) on provider session, turn, fork, rollback, request,
  model reroute, deletion, and failure events, so reports can tell community
  agents apart;
- provider session start kind, such as fresh starts, resumes, same-provider
  restarts, and provider switches;
- model reroute events with sanitized from/to model values and a categorized reason;
- failed turn and provider runtime error events with categorized failure
  reasons, such as a usage limit, a full context window or a refused request.
  The category comes from the agent's own error code when it gives one, and
  otherwise from the error's wording. Only the category is sent;
- explicit thread fork events with source/target agent kinds (never custom
  account names), sanitized source/target model values, and context counts;
- when an agent asks for your approval, with the agent kind and the type of
  request (such as a command or a file change, never what it is), and how you
  answer;
- once a day, how many calls agents running outside Threadlines (local or
  always-on assistants over the relay) made to each of their tools, by the
  tool, door (`local` or `assistant`), and how it answered (started, busy,
  refused and so on). Never the agent's name, a project or a thread's content;
- thread rollback and delete events;
- themes: when an agent shows one in a chat (and whether it's a new version of
  one it showed before); when one is kept in this computer's theme library,
  and whether the same theme was already kept there (a Duplicate) or this
  was a new version updating a copy kept before; and when
  one is deleted from it. Each says where the theme came from (made by an
  agent, brought in from VS Code / Open VSX, imported from a file, a copy of a
  starter, made by hand, or unknown for a theme file that doesn't say), whether
  it's light or dark, the kind of live art it has (grid, pixels or canvas) or
  none, and whether it sets its own fonts. Never a theme's name, prompt,
  colors, art, fonts or the thread it came from. A theme another computer
  kept, arriving with its library, is counted there, not again here. A
  theme kept from the Showcase says so as its origin;
- the theme Showcase: when someone tries a theme from it (and whether it's a
  featured one), when someone shares one of theirs to it, with the same
  theme details as above plus its license and whether the prompt went with
  it, and when someone takes a share back (nothing about the theme). Never
  the theme's name, credit, GitHub account or pull request;
- GitHub starring and Sponsor links: when the app already checks your GitHub
  star status on this computer, whether the GitHub CLI is signed in, signed
  out, missing, or unavailable (and whether this account already starred
  Threadlines), sent once per server run and again only if that answer changes;
  for the star prompt, when eligibility is reached, when it is skipped because
  you already starred, when it is shown (one-click or external link, GitHub CLI
  status, and whether it is asking a second and last time), and when it is
  dismissed; when you click one-click
  Star on GitHub, which placement it came from (`popup`, `settings`,
  `empty_state`, or `command_palette`), whether it was a retry, and the
  categorized outcome (such as `starred`, `permission_denied`,
  `account_mismatch`, `uncertain`, or `unavailable` with a categorized reason);
  and when you click an external Star on GitHub or Sponsor link, which
  placement it came from and whether it was a fallback after one-click starring
  failed. Never your GitHub account name, whether your account sponsors
  Threadlines, or raw error text;
- basic counts and feature flags on startup such as project count, thread
  count, single-agent thread count and multi-agent room counts (total rooms,
  2-agent rooms, and 3+ agent rooms, excluding deleted and moved-away threads),
  lead chat count, projects with a brief, project notes, extra accounts,
  outbound and inbound linked computers, how many of the inbound ones are set to
  Allowed or Off, paired devices by kind (phones,
  tablets, browsers, and remote desktop clients), enabled scheduled/event tasks,
  connected outside agents and assistants, how many themes are kept in the theme
  library, and whether devices and restart continuation are enabled.

Each event includes basic environment properties such as operating system, CPU
architecture, Threadlines version, whether the runtime is the desktop app or
CLI/web server, and on server events whether it is running under WSL (`isWsl`,
never the distribution name).

## What We Do Not Collect

Threadlines does not send:

- prompts or agent responses;
- code, diffs, file contents, repository names, or project file paths (the
  desktop startup failure report above scrubs your home folder path, though
  system or non-home paths printed during a fatal server crash may still
  appear);
- terminal input or terminal output;
- raw custom/private model names;
- raw provider error messages or stack traces (except the scrubbed startup
  failure report above when the desktop app's background service cannot boot);
- provider API keys, auth tokens, secrets, or arbitrary environment variable
  values (the desktop startup failure report scrubs common credential shapes);
- Codex, Claude, GitHub, or other third-party account identifiers, including
  the account name or email shown next to a signed-in agent.

Threadlines does not add an IP address to the analytics payload. As with any
HTTPS request, the receiving service can see the source IP at the transport
layer. The Threadlines PostHog project is configured to discard client IP data
after any transient GeoIP enrichment or bot detection, so it is not stored with
events.

## Test and CI Runs

Threadlines sends nothing when it can tell a run is throwaway:

- the `CI` environment variable is set to anything other than a false value
  (`false`, `no`, `off`, `0`, `n`), as it is on GitHub Actions and most other
  CI services;
- its data folder (`THREADLINES_HOME` or `--base-dir`) is inside the system
  temp folder, which is how smoke tests and test runs usually start fresh.

`THREADLINES_TELEMETRY_ENABLED=true` overrides both. If you test a real
Threadlines build with a fresh data folder somewhere else, set
`THREADLINES_TELEMETRY_ENABLED=false` so the run doesn't count as an install.

## Anonymous Identifier

When telemetry is enabled, Threadlines creates a random install identifier in
its local state directory and sends only a SHA-256 hash of that identifier as the
analytics `distinct_id`.

Deleting the Threadlines local state directory resets this identifier.

## Configuration

Official builds may include the public PostHog project token at build time so
that users do not need to configure analytics manually.

Environment variables:

- `THREADLINES_POSTHOG_KEY`: PostHog project token.
- `THREADLINES_POSTHOG_HOST`: PostHog host. Defaults to `https://us.i.posthog.com`.
- `THREADLINES_TELEMETRY_ENABLED`: optional process-level override for local
  development and testing. Set to `false` to disable telemetry for the process,
  or `true` to send it even from a CI or temp-folder run.
  Release builds also use `false` as a build-time kill switch and omit the
  bundled PostHog token; `true` permits bundling while the in-app opt-out remains
  authoritative at runtime.
- `THREADLINES_TELEMETRY_FLUSH_BATCH_SIZE`: optional batch size override.
- `THREADLINES_TELEMETRY_MAX_BUFFERED_EVENTS`: optional in-memory buffer limit.

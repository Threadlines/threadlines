# Claude

This guide is for people who want to use more than one Claude setup in Threadlines.

Common reasons:

- use separate work and personal Claude accounts
- try a different Claude Code configuration without disturbing your main setup
- run Claude through a router such as Claude Code Router
- use external providers exposed through a Claude-compatible workflow

## I Only Use One Claude Account

Use the default provider and log in with Claude Code normally:

```bash
claude auth login
```

Or use `Sign in` on the Claude row in `Settings -> Providers`. Threadlines runs the same sign-in for
you and opens the sign-in page.

## Keeping Claude Sign-In Fresh

If Claude reports `Not logged in` inside Threadlines, use the terminal command:

```bash
claude auth login
```

Claude may also print `Please run /login`, but that in-session slash command can be unreliable when
Claude is running through Threadlines' managed SDK session. Threadlines treats that message as a
provider sign-in problem and opens the terminal login command instead.

A saved Claude sign-in also has an end date of its own, which renewing does not move. Claude
Code 2.1.318 and later saves it at sign-in, and the sign-in can stop working up to 3 days before
it. From 10 days before, Threadlines says so on the Claude row in `Settings -> Providers` and in a
notice above the message box, with `Sign in again`. Signing in again gives a new date. The notice's
X hides it until then. Chats on an API key or a long-lived token don't get the notice: they don't
use that sign-in.

### Machines Without A Browser

On a server or in Docker, `Sign in` still works: `claude auth login` shows an address to open on any
device, and you paste the code the page gives you back into the sign-in panel.

Threadlines never saves a Claude token. Claude Code can also run on a one-year token from
`claude setup-token`, which Anthropic documents for machines without a browser: set it as
`CLAUDE_CODE_OAUTH_TOKEN` in the environment Threadlines starts from (your shell, a service file, or
the container's settings). Claude reads it from there. Threadlines refuses to save one in a
provider's Environment variables, and removes any token an older version saved: those setups sign in
to Claude again.

`ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` win over Claude's own sign-in. When either is set for a
Claude provider, its Account section says so and offers `Use Claude sign-in`, which clears them and
writes blank values for those names (and `CLAUDE_CODE_OAUTH_TOKEN`) so ones inherited from your
shell don't apply either.

## When Claude's Service Ends A Turn With An Error

If Claude's service refuses or drops a request in the middle of a turn (an access error, a usage
limit, an overloaded service), the turn is marked failed and the chat shows the service's own
message. It offers `Retry` when sending the message again can help. Your next message starts a new
turn as usual.

Threadlines offers `Sign in` only when the message says the sign-in itself was rejected. A `403`
means the service knew the account and refused the request, so signing in again would not help.

## When Claude Code Won't Start

Sometimes Claude Code refuses to start at all: a settings file that is not valid JSON, a proxy
address it cannot read, a version too old for Anthropic, an organization that blocks the account.
Claude Code says why before it exits, and the chat shows those words once, as the reason the turn
failed. For a broken settings file that includes the file's path and where its backup is.

- Threadlines does not keep retrying: the same start would fail the same way. Fix what the
  message names, then `Retry`.
- Threadlines offers `Sign in` only when the reason is a sign-in that ended (a gateway sign-in, or
  an organization that refused the account).
- A Claude Code too old to report its reason still shows `Claude Code process exited with code 1`.

## Subagent Reports That Arrive Together

Since Claude Code 2.1.321, reports from background subagents that are waiting at the same moment
are answered in one reply. Claude Code still marks each report as handled on its own. Threadlines
counts only the reply as a turn, so a message you send while reports are landing keeps its own
turn, and the suggested next message stays with the reply it belongs to.

## Claude Code Mode (Experimental)

Code Mode is an experimental Claude Code feature: Claude writes a short JavaScript program, run by
its `REPL` tool, that makes several tool calls in one step and passes on only the part of their
output Claude needs. Turn it on in `Settings -> Threads` under New threads (`Claude Code Mode`). It
is off unless you turn it on, and applies to every Claude account.

- **No restart.** The next new Claude chat starts in Code Mode. Chats already started keep the mode
  they began in, whichever way you set the switch later, so turning it off never changes an active
  Code Mode chat.
- **In the chat.** The tool calls a program makes show up as ordinary steps (Read, Bash, Edit and
  so on) and ask for approval one by one, as they would without Code Mode. The program itself
  isn't shown.
- **When Claude Code can't use it**, for example on a model older than Opus 5.5 or Sonnet 5.5, or
  with an API key helper, the chat shows Claude Code's reason once and that chat goes on without
  Code Mode. On Claude Code 2.1.339 and later, a resumed Code Mode chat whose model or setup can't
  use Code Mode usually switches to ordinary tools for good, and Threadlines clears Code Mode from
  that chat's resume state once it opens. On older Claude Code versions (or when Claude Code refuses
  a resume over a temporary error), the chat keeps Code Mode until the cause is fixed.
- **Starting a chat.** Claude Code refuses Code Mode in a process started ahead of time, so with
  Code Mode on, a new chat starts Claude when you send the first message instead of while you type.
- **Auto mode.** Claude Code's safety check reads each program once before it runs, not each tool
  call the program makes, so it can't see values the program works out as it runs.
- **Rooms.** On Claude Code 2.1.339 and later with a direct Anthropic connection, a quick side
  answer forks a Code Mode chat into ordinary read-only tools. On older versions, or behind a custom
  gateway or third-party provider, it answers from the room's recent messages instead.

Threadlines turns it on with `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the session's `--settings`,
the only place `claude -p` and the Agent SDK read it, and records the choice in the chat's resume
cursor. It needs Claude Code 2.1.323 or newer. With an older one, a new chat says so once and goes on
without Code Mode.

## Usage Numbers And The Normal Sign-In

Threadlines asks Claude Code for the 5h, Weekly and per-model numbers, the same ones its `/usage`
screen shows. Claude Code fetches them with its own sign-in; Threadlines never sends a Claude
sign-in anywhere. The question rides along in the status check Threadlines already runs every five
minutes, so it starts no extra Claude process. Chat replies update the meters in between.

The numbers always come from the normal Claude sign-in. A Claude setup that chats on a long-lived
token from its environment can't read them, so for that setup Threadlines asks a short Claude run
without the token instead. That run also lets Claude renew the normal sign-in when it is due.

- If a check gets no numbers (Claude Code is too old to answer, or the request does not get
  through), the meters keep their last numbers and the check is tried again. A row that is more
  than ten minutes old says how old it is (`as of 25m ago`).
- If the normal sign-in is signed out, the meters keep their last numbers and update each time you
  chat. The meter says so and offers `Sign in`. Chat on a long-lived token keeps working either way.
- The per-model weekly rows only update with the normal sign-in.

Threadlines only says "signed out" when Claude's stored sign-in is really gone. It never asks you to
sign in over a failed check.

### How Threadlines Keeps The Sign-In Alive

Claude Code renews its sign-in a few minutes before it expires, and each renewal replaces the saved
token. A Claude process that is stopped in the middle of a renewal can leave the saved token dead,
and then only signing in again brings it back. Threadlines works around that:

- Its status check leaves Claude running until a renewal it started has been saved.
- It reads the signed-in email from Claude's own account record instead of running
  `claude auth status`, which starts a renewal and exits without waiting for it.

Other tools on the same computer can still do this. If you script `claude` yourself, do not put a
kill timeout on it.

### Test Runs Use Their Own Claude Folder

A Threadlines run whose data folder is inside a temp folder (`/tmp` or the system temp folder) is
treated as a test run. It keeps Claude in `claude-config` inside that data folder, so it starts
signed out and cannot read or renew your real sign-in. An account whose folder points outside the
test run's data folder is not started.

To use your real Claude sign-in in such a run on purpose, start it with:

```bash
THREADLINES_SHARE_CLAUDE_SIGN_IN=true
```

Setting `CLAUDE_CONFIG_DIR` yourself also turns this off.

## Add Another Claude Account

Open `Settings -> Providers`, open the Claude row, and choose `Add another Claude account`. The `+`
at the top of the page has the same option.

1. Give the account a name (for example `Work`) and pick a color.
2. Choose `Sign in to Claude` and finish signing in on the page that opens.

The account shows up as `Claude · Work` with a colored letter on its logo in Settings, the model
picker, and the chat. Its row shows its own email and usage.

What Threadlines does for you:

- creates a private Claude folder for the account under `~/.threadlines/userdata/accounts/` and runs
  Claude with `CLAUDE_CONFIG_DIR` pointing at it, so its login is stored separately (on a Mac, in
  its own keychain item). Your terminal stays signed in to your main account.
- links your instructions and extensions from `~/.claude` into that folder (`CLAUDE.md`, `rules`,
  `settings.json`, `skills`, `agents`, `commands`, `plugins`, `output-styles`, `workflows`), plus
  the conversation history (`projects`, `file-history`, `todos`, `plans`), so the new account
  behaves like your main one
- keeps everything account-specific private: the login, `.claude.json`, organization policy and
  caches
- leaves `HOME` alone, so the agent's own commands keep your git identity, SSH keys and GitHub
  login

To remove an account, open its row and choose `Remove account`. Threadlines signs it out (which
also removes its keychain item) and deletes its folder. Chats that used it stay, and can continue on
another account.

Two things don't carry over to an extra account: MCP servers you added at user scope (they live in
`.claude.json`, which holds the account's login details), and anything a shared `settings.json`
does to authentication. If your `settings.json` sets an `apiKeyHelper` or an Anthropic key in
`env`, every Claude account uses it, and the account's row shows that sign-in instead.

## Which Account Am I Using?

Open Settings and look at the provider row. Threadlines shows the signed-in email for each account.
Emails are blurred by default; click the blurred email to reveal it.

In the model picker, each Claude account has its own tab, with how much of its usage limit is used
next to its name.

## Can I Switch Claude Accounts In An Existing Thread?

Yes. Accounts added with `Add another Claude account` share your main Claude conversation history,
so a thread moves between them and Claude resumes the full conversation, for example when one
account hits its limit.

To let Threadlines pick the account with the earliest weekly reset, see
[Automatic account switching](automatic-account-switching.md).

A Claude setup with its own separate folder (one you chose, or a custom `CLAUDE_CONFIG_DIR`) keeps
its own history. Switching a thread to it still works, but Threadlines asks first: the new setup
picks up from a recap of the conversation.

## Advanced: Choose The Account's Folder

In the add-account form, `Use a folder I choose` takes a folder on the computer Claude runs on. This
is handy when you also use that account from a terminal:

```bash
CLAUDE_CONFIG_DIR=~/claude-work claude
```

Threadlines creates the folder if it's missing and links the shared entries it doesn't already
have. Entries already in the folder stay its own. Removing the account later never signs it out or
deletes the folder.

The older `Claude HOME path` setting still works, but it replaces `HOME` for everything the agent
runs, which hides your git, SSH and GitHub settings from its commands. Prefer `Account folder`.

## I Want To Use OpenRouter

Use this when you want Claude Code to talk to OpenRouter directly, without running a local router.
This is the simplest external-provider setup.

OpenRouter provides a Claude Code integration through Claude's Anthropic-compatible environment
variables.

### Configure A Claude OpenRouter Provider

Add or edit a Claude provider in Threadlines Settings:

```text
Display name: Claude OpenRouter
Binary path: claude
Account folder: ~/.claude_openrouter
```

In that provider's Environment variables section, add:

```text
ANTHROPIC_BASE_URL   https://openrouter.ai/api
ANTHROPIC_AUTH_TOKEN sk-or-...                Sensitive
ANTHROPIC_API_KEY                              Empty value
```

Mark `ANTHROPIC_AUTH_TOKEN` as sensitive. Threadlines stores the value as a server secret and does not
send it back to the app after saving.

If you want this setup isolated from your normal Claude account, create that folder first:

```bash
mkdir -p ~/.claude_openrouter
```

If you previously used the same Claude folder with a normal Anthropic login, run `/logout` in a Claude
Code session for that folder before using OpenRouter. Otherwise Claude Code may keep using cached
Anthropic credentials instead of the OpenRouter token.

### Pick OpenRouter Models

OpenRouter can route Claude Code's default model roles to OpenRouter model IDs.

Example:

```text
ANTHROPIC_DEFAULT_OPUS_MODEL    anthropic/claude-opus-4.6
ANTHROPIC_DEFAULT_SONNET_MODEL  anthropic/claude-sonnet-4.6
ANTHROPIC_DEFAULT_HAIKU_MODEL   anthropic/claude-haiku-4.5
CLAUDE_CODE_SUBAGENT_MODEL      anthropic/claude-sonnet-4.6
```

Add those to the same provider's Environment variables section if you want stable model choices.

### Verify OpenRouter Is Being Used

Open a Claude session and run:

```text
/status
```

You should see the Anthropic base URL set to:

```text
https://openrouter.ai/api
```

You can also check the OpenRouter activity dashboard for requests from your API key.

### Common OpenRouter Mistakes

- Use `https://openrouter.ai/api`, not `https://openrouter.ai/api/v1`, for Claude Code.
- Set `ANTHROPIC_AUTH_TOKEN` to your OpenRouter API key.
- Set `ANTHROPIC_API_KEY` to an empty string so Claude Code does not try to use an Anthropic login.
- Put these variables on the Claude provider instance, not in global shell startup files.

OpenRouter's setup can change over time. Use its upstream Claude Code guide for the current details:
<https://openrouter.ai/docs/guides/guides/claude-code-integration>.

## I Want To Use Claude Code Router

Claude Code Router is useful when you want a local routing layer with more control than a direct
OpenRouter setup.

Threadlines does not need a special Claude Code Router provider. Treat the router as a Claude
environment.

Use this when you want Claude Code Router to decide which upstream model or provider handles Claude
requests.

High-level flow:

1. Start Claude Code Router.
2. Add or configure a Claude provider in Threadlines.
3. Put the router's required variables on that provider instance.

Configure a Claude provider:

```text
Display name: Claude Router
Binary path: claude
Account folder: ~/.claude_router
```

Then copy the variables that `ccr activate` would export into the provider's Environment variables
section. Mark tokens and API keys as sensitive.

If you want the router-backed setup to stay separate from your normal Claude account, create and log
in with a dedicated folder first:

```bash
mkdir -p ~/.claude_router
ccr start
ccr activate
CLAUDE_CONFIG_DIR=~/.claude_router claude auth login
```

Claude Code Router's setup can change over time. Use its upstream README for the current install and
configuration steps: <https://github.com/musistudio/claude-code-router>.

## I Want Different Claude Settings, Not A Different Account

Create another Claude provider with the same account if you want a named preset.

Examples:

- "Claude Default"
- "Claude Router"
- "Claude Experimental"

If the preset needs different Claude files, give it its own `Account folder`. If it needs
different API keys, base URLs, or router settings, use Environment variables.

Do not put environment variable assignments in `Launch arguments`.

## Claude Fable 5, 5.1 And 5.2

Threadlines shows Claude Fable 5.2 when the configured Claude Code binary is `2.1.321` or newer,
Claude Fable 5.1 from `2.1.257`, and Claude Fable 5 from `2.1.170`. An older Claude Code still
shows a Fable model once it reports that model for your account (see
[New Claude Models Need No Threadlines Update](#new-claude-models-need-no-threadlines-update)).
Select a Fable model in the
model picker when you want Anthropic's highest-capability widely available model for long-running
or difficult work. Claude Code `2.1.321` makes Fable 5.2 the model its bare `fable` alias resolves
to. Threadlines gives a bare `fable` no meaning of its own, so it always means what Claude Code
means by it; `fable-5.1` still means Claude Fable 5.1.

Fable 5.2 reasons at Medium unless you pick another level, because that is Claude Code's own
default for it (the Claude API's default is `high`). It also offers Claude Code fast mode, which
draws on usage credits. Fable 5.1 and 5 keep High as their default and have no fast mode.

Anthropic documents every Fable model on the Claude API as a 1M-context model where the 1M maximum
is also the default. Threadlines does not expose a 200k Fable selector because the bare
`claude-fable-5`, `claude-fable-5-1` and `claude-fable-5-2` model ids still run with the 1M window
on the Claude API.

Fable availability and usage-credit requirements depend on the active Claude account and plan. The
live Claude model catalog is the authoritative signal for the current provider instance; the curated
fallback catalog only describes models that the installed Claude Code version can understand.

Fable has content-based fallback for some cybersecurity, biology, chemistry, and distillation-like
requests. If a request is flagged, Claude Code may switch that session to Opus and show a transcript
notice. This can happen from repository context alone in security-heavy or biology-heavy workspaces.

## Claude Opus And Sonnet 5.6

Threadlines shows Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`)
when Claude Code lists them, which it does from `2.1.354`. That version also points the bare `opus`
and `sonnet` aliases at them. Threadlines has no entry of its own for either: their names, levels and
default come from Claude Code, as described under
[New Claude Models Need No Threadlines Update](#new-claude-models-need-no-threadlines-update). Both
have a native 1M context window, support `low` through `max` effort, and reason at Medium unless you
pick another level.

Fast Mode on Opus 5.6 depends on the account. Anthropic offers it on Google Cloud, but not on Claude
subscriptions or the Claude API, so the picker shows the switch only when Claude Code reports it.
Opus 5.5 keeps Fast Mode on subscriptions and the API.

## Claude Opus 5 And 5.5, And Live Model Discovery

Threadlines shows Claude Opus 5.5 when the configured Claude Code binary is `2.1.280` or newer, and
Claude Opus 5 from `2.1.219`. The canonical model ids are `claude-opus-5-5` and `claude-opus-5`.
Claude Code `2.1.280` through `2.1.353` resolve their bare `opus` alias to Opus 5.5. Threadlines
gives a bare `opus` no meaning of its own; `opus-5` still means Claude Opus 5. Both use a native 1M
context window, support `low` through `max` effort, and expose Claude Code fast mode. As in Claude
Code, Opus 5.5 reasons at Medium unless you pick another level, and Opus 5 at High.

Older Claude Code versions list native-1M models only as `<model>[1m]`, and the `default` row carries a
label such as "Default (recommended)". Threadlines drops the suffix from a model it knows, or Claude
Code says, has no other window. It always names a live model from its id, so the picker shows the
model name rather than the alias label.

Threadlines also reads the model catalog returned by Claude Agent SDK initialization. Models reported
by the active Claude account appear before Threadlines' curated historical catalog, and the model
behind Claude's `default` row becomes that provider instance's default in Threadlines. Curated entries
still supply richer Threadlines-specific metadata and remain available as an offline fallback when
Claude initialization cannot return a live catalog.

## New Claude Models Need No Threadlines Update

Claude Code reports the models your account can use, and for a claude.ai sign-in that list comes
from Anthropic. Threadlines lists every model it reports, including one this Threadlines has never
heard of and one it would otherwise expect a newer Claude Code for.

- **Options.** A model Threadlines has no entry of its own for takes the options Claude Code
  reports: its reasoning levels, Fast Mode, and Ultracode when Extra High is among the levels.
- **Default reasoning.** Claude Code's list names a model's levels but not which one it defaults to.
  So the status check asks: it switches its own short session to each listed model and reads the
  level Claude Code would run it at (`applyFlagSettings`, then `getSettings`). Claude Code answers
  from memory, in a few milliseconds a model, with no request to Anthropic. That level is marked as
  the default, also over the one in a Threadlines entry. A level you saved in Claude Code with
  `/effort` is not used, but `CLAUDE_CODE_EFFORT_LEVEL` and an organization's effort limit are,
  since they decide what runs.
- **When it does not say.** The SDK leaves `getSettings` out of its published types, so it may
  change. Without an answer a model keeps the default its Threadlines entry marks. One with no entry
  starts on `Default`: Threadlines sends no level and Claude Code picks.
- **A check that cannot ask.** When a status check cannot reach Claude Code, the models it last
  reported stay, in the picker and for chat, titles and commit messages alike. An answer that no
  longer lists a model removes it.
- **Models Claude Code stops reporting.** It lists current models only. When a model drops off its
  list and Threadlines has no entry for it, the picker stops offering it, but a thread, a room
  agent or a setting already on it keeps it, with its options. In the provider's model list it
  reads `no longer listed`. Switch that thread to another model and the old one is gone from its
  picker. To pick it again, add its id under the provider's custom models: it comes back as your
  own entry, with the options it had.
- **Spellings.** A dotted version such as `fable-5.3` or `claude-fable-5.3` resolves to Claude's
  own id, `claude-fable-5-3`, with no entry per model.
- **Bare family names.** `fable`, `opus`, `sonnet` and `haiku` are Claude Code's names, and it
  points them at the newest model for your account. Threadlines has no fixed meaning for them. A
  saved pick written that way resolves to the model Claude Code lists under that name today. Added
  as a custom model, the name is passed to Claude Code as written, so it follows the newest.

An "update Claude Code" note only names a model that is missing from the list. A model Claude Code
reports is there, so nothing asks you to update for it.

## Claude Usage Resets

Anthropic occasionally gives subscription plans a limit reset, for example one saved reset with the
Opus 5.5 launch. A reset refills the 5h or weekly limit right away without moving the weekly reset
day. Anthropic's [help page](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset)
says to spend a reset from `Settings -> Usage` on claude.ai or in the Claude desktop app, and that
the button isn't in Claude Mobile or in Claude Code in the terminal or IDE.

Anthropic offers no public way for another app to claim a reset, so Threadlines never claims one.
Where Codex shows a `Reset` button, a Claude provider shows `Use on claude.ai`, which opens
`https://claude.ai/settings/usage`: on the provider card, in the composer usage popover, and on a
usage-limit error. Limits are shared across the account, so a reset spent on claude.ai also refills
Claude inside Threadlines.

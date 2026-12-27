# Agents outside Threadlines

Claude Code, Codex, Gemini CLI, Cursor and other agents you run outside
Threadlines can use it: list your projects, start a thread, wait for its reply,
send it more work and stop it. You approve each one first, in Threadlines, and
pick how much it may do: See threads, Start threads, or Work with all threads.

Its tools:

| Tool             | What it does                                                                                                                                                                   | Access |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `computers`      | This computer, and your linked computers it may also use.                                                                                                                      | See    |
| `projects`       | The projects it may use.                                                                                                                                                       | See    |
| `agents`         | The agents and models a thread can run on.                                                                                                                                     | See    |
| `threads_list`   | Threads in its projects, with their status.                                                                                                                                    | See    |
| `thread_read`    | A thread's messages and what it waits on: the command an approval is for, a question and its options, a plan. Long messages come clipped; by `messageId` it reads one in full. | See    |
| `thread_wait`    | Waits for a thread to stop working.                                                                                                                                            | See    |
| `inbox`          | What needs you right now, and what finished or failed since it last looked.                                                                                                    | See    |
| `thread_changes` | A thread's branch, the files it changed, and its pull request's checks and review.                                                                                             | See    |
| `thread_start`   | Starts a thread.                                                                                                                                                               | Start  |
| `thread_send`    | Sends more work to a thread it started (queued while it works). At Work, to any thread in its projects.                                                                        | Start  |
| `thread_stop`    | Stops a thread it started. At Work, any thread in its projects.                                                                                                                | Start  |
| `thread_answer`  | Answers an agent's question in a thread. Never an approval.                                                                                                                    | Work   |

`inbox` only lists what finished or failed while an assistant is connected
(Settings → Connections → Assistants): that's when this computer keeps the
record, for 7 days. What needs you is always there.

## Connect an agent

Open Settings → Connections → Agents. It shows this computer's address for
agents, for example `http://127.0.0.1:3773/mcp/connect`, and the command for
each agent:

| Agent       | Add it                                                                   | Sign in                                                  |
| ----------- | ------------------------------------------------------------------------ | -------------------------------------------------------- |
| Claude Code | `claude mcp add --transport http threadlines <address>`                  | `/mcp` in Claude Code, or `claude mcp login threadlines` |
| Codex       | `codex mcp add threadlines --url <address>`                              | `codex mcp login threadlines`                            |
| Gemini CLI  | `gemini mcp add --transport http threadlines <address>`                  | `/mcp auth threadlines`                                  |
| Cursor      | `"threadlines": { "url": "<address>" }` under `mcpServers` in `mcp.json` | Cursor asks when it first connects                       |

Signing in opens your browser on a small Threadlines page with a code. At the
same moment Threadlines asks you, in its own window:

- **What it can do.** See threads: your projects, your agents, and every
  thread's status and messages. Start threads: all of that, plus starting
  threads and sending to or stopping the ones it started. Work with all
  threads: all of that, plus sending to, stopping and answering questions in
  any thread in its projects. No agent asks for Work; only you can give it,
  to an agent that asked to start threads.
- **Projects.** All of them, or the ones you pick.
- **Highest access.** The most access a thread may have for it to start,
  send or answer there. Supervised by default.

Check that the code matches the one in your browser, then Allow. The name in the
dialog is the one the agent gave; Threadlines can't check it.

Sign-in happens once. Later runs, including unattended ones like `claude -p` or
`codex exec`, use it until you remove the agent or don't use it for 90 days.

## Your other computers

An agent connected here can work on your other computers too: the ones linked
to this one in Fleet. Each tool takes `computer`, an id from `computers` (a name works when only one computer has it). In
the agent's Change dialog (Settings → Connections), Other computers lists them;
Ask puts the same approval in front of you on that computer, and it can never
do more there than here. Remove there, or here, takes it away. This computer
has to be on: the agent's calls go through it.

## The `threadlines` command

For scripts, and for agents that run shell commands but don't speak MCP. In the
desktop app, Settings → Connections → Agents → Threadlines command → Install
puts `threadlines` on your PATH (macOS asks for your password once). An npm
install of Threadlines already has it.

```sh
threadlines connect                      # sign in once; approve it in Threadlines
                                         # (prints the link too, if no page opens)
threadlines projects
threadlines thread start app "Fix the flaky login test" --wait
threadlines thread send <id> "Also update the changelog" --wait
threadlines thread list --mine
threadlines thread read <id>
threadlines thread read <id> --message <messageId>   # all of one long message
threadlines thread stop <id>
threadlines computers                    # your linked computers it may use
threadlines thread list --computer "Windows PC"
```

`thread start` uses your default agent unless you name one with `--agent`.
Run `threadlines agents --json` to find the instance, model and reasoning
levels. For example, on a Claude model that supports both settings, add
`--agent claudeAgent/claude-opus-5-6 --reasoning xhigh --option ultracode=true`.
Use `--reasoning default` for the provider's own level. Both flags require
`--agent`. Repeat `--option <id>=<value>` for more settings. The command
reads `true` and `false` as switches and other values as text. A provider
may ignore an option it doesn't support.

Every command takes `--json`. `--wait` prints the thread's whole reply, however
long. It and `threadlines thread wait` exit with:

| Code | Means                                                                 |
| ---- | --------------------------------------------------------------------- |
| 0    | Done: the thread's latest turn finished.                              |
| 1    | Its latest turn was stopped or failed.                                |
| 2    | It needs you: an approval, a question or a plan waits in Threadlines. |
| 3    | `--timeout` ran out.                                                  |
| 4    | Refused: not allowed, not found, busy, or over a limit.               |
| 5    | Not signed in (run `threadlines connect`), or Threadlines isn't open. |

The installed command never starts a second Threadlines; it only talks to the
app.

### From another computer, with a key

On an assistant's own computer (or any machine without your Threadlines), make
a key in Settings → Connections → Assistants → Create a key, then:

```sh
threadlines connect --url https://connect.threadlines.dev/mcp --key tlak1.…
export THREADLINES_URL=https://connect.threadlines.dev/mcp
threadlines thread list
```

`connect --url` keeps the key on that computer; `THREADLINES_KEY` works instead
if you'd rather not keep it. With `THREADLINES_URL` set, every command goes to
your computer through the relay, and `thread start` answers as soon as the
thread is being set up (use `--wait` to follow it). Your computer has to be
awake with Threadlines open. Removing the key in Settings cuts it off at its
next call. Removing the app leaves the command behind; remove it from Settings first,
or delete `/usr/local/bin/threadlines` (macOS), `~/.local/bin/threadlines`
(Linux) or `%LOCALAPPDATA%\Threadlines\bin` (Windows).

## What an agent can and can't do

- It sees only the projects you gave it. A thread elsewhere looks like it
  doesn't exist.
- At Start it can send to and stop only threads it started; at Work, any
  thread in its projects. Either way, only while the thread's access is at or
  below its highest access. If you raise a thread above it, the agent can read
  that thread but no longer drive it.
- While a thread is working, a message it sends waits in the thread's queue
  and goes as the next turn, one per thread at a time. You see it above the
  message box as "Queued from" its name, and can remove it. Stop, or a turn
  that ends in an error, takes it back. While a thread waits on you, a send
  answers "busy".
- It never answers approvals, plans or forms. At Work it can answer an
  agent's questions; the rest waits for you in Threadlines, and the agent sees
  what's waiting and can tell you.
- Once its text reaches a thread's agent (a message or an answer), that
  agent's Threadlines tools only read and its browser panel is off, until it
  starts fresh. Your next message there does that, or Start fresh on the
  thread's notice. So outside work can't use the thread's agent to reach
  further than you allowed.
- Threads it starts are labelled with its name, and so are the messages it
  sends. They get no Threadlines agent tools of their own: they can't start
  more threads, invite agents or schedule tasks.
- Limits: 120 calls a minute, 4 of its threads running at once, 50 new threads
  a day.

## Change or remove an agent

Settings → Connections lists every signed-in agent under **Agents that can use
this computer**, with what it may do and when it was last used. The
`threadlines` command shows there under its own name once you've run
`threadlines connect`, apart from the Install row. **Change** applies on its
next call. A tool you newly allowed shows up the next time the agent lists its
tools, usually when it starts. **Remove access** cuts it off on its next call;
it has to sign in again to come back. Threads it started stay, with its name.

**Deny all** turns down every waiting sign-in and stops new ones for 10
minutes, in case something keeps asking. **Take requests again** ends that
early.

## Honest limits

- Agents connect only on this computer, over `127.0.0.1`. Connections from
  another machine, through Tailscale or a proxy, are refused. ChatGPT and
  claude.ai connectors can't reach it.
- The access level protects you from an agent that can only use these tools,
  including one tricked by something it read. An agent that can run commands
  on your computer as you can read Threadlines' data folder anyway; no setting
  here changes that.
- The address includes the port. If Threadlines starts on a different port
  (when something else holds 3773), add the agent again with the new address.
- If Threadlines restarts in the moment an agent starts a thread, that thread
  can be left without its first message. It stays visible in the sidebar; the
  agent is told to start again.
- Cursor may send its web address for the sign-in instead of the one on your
  computer. Threadlines only accepts the one on your computer; if Cursor's
  sign-in fails, tell us.

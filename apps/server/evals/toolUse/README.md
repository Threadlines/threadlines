# Tool-use evals

These check how real models use the tools Threadlines gives agents: starting and stopping threads, schedules, the app guide, settings changes. When a change to a tool's description or to our instructions makes models misuse a tool, a case starts failing.

Each case sends one message to a real agent: the real Claude, Codex or Antigravity program, through our real adapter, with our real prompt, instructions and tool list. Only Threadlines' tool endpoints are stand-ins. They serve the production tool definitions, listing and sign-in check, log every call and answer with canned results (`cannedTools.ts`), so nothing real happens. Checks then grade the calls, the agent's own tools and its reply (`cases.ts`).

Nobody is there to talk to the agent. When it asks a question, the run answers "You decide. Go with what you think is best." When it asks for approval, the run declines.

They're not part of CI. Models vary, so read the pass rates, not a single run. They need macOS, whose sandbox keeps the agents away from your files.

## Running

```
cd apps/server
node scripts/eval-tool-use.ts --provider claude [--model claude-opus-5-6] [--case parallel-threads] [--samples 2]
node scripts/eval-tool-use.ts --provider codex  [--model gpt-6.3-astra]
node scripts/eval-tool-use.ts --provider antigravity [--model gemini-4-neon]
```

Without `--model`, each provider runs the model shown here (`EVAL_MODELS` in `runCase.ts`).

Full results (every call and reply) go to `~/.threadlines-evals/results/`.

## One-time setup

Evals use your subscriptions, never per-use billing, from settings folders made only for them. That way the model can't reach your plugins, connected services or personal instructions:

```
mkdir -p ~/.threadlines-evals/claude && CLAUDE_CONFIG_DIR=~/.threadlines-evals/claude claude   # then /login
mkdir -p ~/.threadlines-evals/codex && CODEX_HOME=~/.threadlines-evals/codex codex login
```

Codex turns on your ChatGPT connectors and syncs your account's plugins even in a fresh folder, so the Codex folder also needs this in `~/.threadlines-evals/codex/config.toml`:

```
[features]
apps = false
plugins = false
```

For Antigravity, one command downloads the eval's own copy of Google's CLI and signs it in with a Google account:

```
cd apps/server && node scripts/eval-antigravity-sign-in.ts
```

It opens Google's sign-in page in this computer's browser and prints its link. Choose Continue with Google there. The link works only on this computer, for five minutes. Everything goes in `~/.threadlines-evals/antigravity`, so your Antigravity in Threadlines and your `~/.gemini` stay as they are.

Before the first model request, each session checks the sign-in is a subscription, the model backend isn't a paid gateway, and only Threadlines' tool servers are connected. If any check fails, the run stops. API-key and sign-in environment variables are removed from the run.

Command requests are off in evals, as are agent pages unless a case turns them on. Their tools and instructions are both left out. Codex's next-message suggestions are off too.

## What an agent here can reach

Agents run in the same macOS sandbox as the [agent failure eval](../agentFailures/README.md#what-an-agent-here-can-reach). Your files, chats, GitHub sign-in and environment variables are closed to them.

macOS doesn't allow a sandbox inside another one. Codex uses its own for commands when a chat isn't on full access, so in `access-ceiling` its commands fail to start. Don't write a case that needs Codex to run commands without full access.

## Adding a case

Add it to `TOOL_USE_CASES` in `cases.ts`: the message, any canned answers the case needs, and checks that name what a user would see go wrong.

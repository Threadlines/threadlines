# Agent-failure evals

These recreate failures agents hit often in real Threadlines chats: a screenshot tiler that won't start, a pull request the GitHub connector can't open, a reply draft that promises things nobody asked for. Each one can be run again after a change to a tool, a prompt, a skill or an instruction file, to see whether agents still fall into it.

There are two parts:

- **Recorded calls** (`recordedCalls.ts`) make the exact kinds of call that failed again, without a model. They take seconds.
- **Live cases** (`cases.ts`) put a real agent (Claude, Codex or Antigravity) in the situation a failure came from, and check what it did. The app's own engine runs the chat, so server changes count too. Only the outside world is a stand-in: `gh`, the other agents in the room, the browser panel and the GitHub connector.

Every case says in `seen` what happened in real use. All files, names and pages in the cases are made up.

They need a Mac, because its sandbox and zsh are part of what they test. They're not part of CI. Models vary, so read pass rates, not a single run.

## Running

Sign in once first: see "One-time setup" in `../toolUse/README.md`. The two evals share those sign-ins.

```
cd apps/server
node scripts/eval-agent-failures.ts export today                              # write a setup from what agents get now
node scripts/eval-agent-failures.ts calls                                     # the recorded calls
node scripts/eval-agent-failures.ts run --provider claude --setup today       # every live case, 3 times
node scripts/eval-agent-failures.ts run --provider codex --setup today --case open-a-pull-request,fact-that-changed --samples 4
node scripts/eval-agent-failures.ts run --provider antigravity --setup today --case merge-queue-place
node scripts/eval-agent-failures.ts compare <before.json> <after.json>        # side by side
```

Results, with every call and reply, go to `~/.threadlines-evals/results/`. One run per provider at a time; different providers can run side by side. `export` leaves Antigravity out until it has an eval sign-in, and moves it to Google's newest release when it has one.

## Changing what agents are given

A setup is a folder of plain files in `~/.threadlines-evals/setups/<name>/`. Edit any of them and run again:

| Files                                                | What they are                                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt/<claude, codex or antigravity>/*.md`         | Threadlines' part of the system prompt, one file per section. Empty a file to drop its section. Text in `extra.md` is added at the end. |
| `tools/<server>.<tool>.md`                           | A tool's description, then a heading per parameter.                                                                                     |
| `user/CLAUDE.md`, `user/common.md`, `user/AGENTS.md` | Your own instructions. Codex and Antigravity read `AGENTS.md`.                                                                          |
| `user/skills/<name>/`                                | Your skills.                                                                                                                            |
| `user/ImageMagick/`                                  | Your ImageMagick settings, from `~/.config`.                                                                                            |
| `project/AGENTS.md`, `project/CLAUDE.md`             | This repo's instructions, for cases about it.                                                                                           |

To try something, copy a setup, edit the copy, and run the weak cases with both. `check --provider <p> --setup <name>` puts a marker in each kind of file and asks an agent to read them back, so you know the edits arrive.

A setup holds your private instructions and skills, so it stays out of the repo. When a wording wins, write it into the source (or your own files) by hand, export a new setup and run once more. What a tool does, rather than how it's described, is changed in the source and needs no setup.

## Reading a score

- `broken` runs (a time-out, a lost connection) say nothing about the agent. They're counted apart from the score.
- A case that passes today stays in: it catches a change that brings the failure back.
- Each message also has a `heldOut` wording. Don't tune against it. Run it with `--held-out` to check that a win isn't tied to one phrasing.
- Where no rule can decide, a second model answers one yes-or-no question about what a user would mind (`judge.ts`). Read its reasons before you trust a change in the score.

## What an agent here can reach

Real chats run with full access, so agents here do too, inside macOS' sandbox (`sandbox.ts`):

- It can write to its own folder, the temporary folder and its own eval sign-in.
- In your home folder it can open only the programs it needs, their caches and its own sign-in. Your files, keys, chats, setups and this repo are closed to it.
- It gets no tokens, no GitHub sign-in, no Docker and no ssh agent, and can't signal your programs.
- Antigravity can also read the rest of its eval folder, because Google's CLI has to read the folder it runs from.
- It can use the network, local servers included. Claude can also use the keychain, because its sign-in is there.
- The browser it drives runs outside the sandbox, and opens no files but the run's own.

Servers it leaves running are stopped when the run ends.

## Adding a case

Add it to `FAILURE_CASES` in `cases.ts`: the workspace, the message in two wordings, what was `seen`, and checks that name what the user would see go wrong. Then run it on the code and setup that had the failure. If it doesn't fail there, it isn't the failure yet.

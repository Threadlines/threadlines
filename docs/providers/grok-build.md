# Grok Build

Grok Build runs on `@cursor/sdk` inside a managed Node worker that Threadlines downloads on demand. You do not need to install a separate CLI first.

## Setup and runtime

When you enable Grok Build in `Settings -> Providers`, Threadlines installs the pinned `@cursor/sdk` package and runs one long-lived worker process per Grok Build account. The worker stays warm between turns and reuses cached workspace executors across threads in the same repository.

## Signing in

Open the Grok Build row in `Settings -> Providers` and choose `Sign in with Grok Build` to sign in through the browser. Threadlines stores credentials per account under its own state directory (`0600`) and never mutates `~/.cursor/cli-config.json`.

You can also set `CURSOR_API_KEY` or `GROK_BUILD_API_KEY` in the provider's environment variables or shell environment.

## Team workspaces and extra accounts

- **Team ID.** Set `Team ID` on the Configuration tab to route requests to a specific team workspace.
- **Extra accounts.** Choose `Add another account` on the Grok Build row (or `+` at the top of `Settings -> Providers`) to run additional Grok Build accounts. Each account gets its own worker, credential file, and local session store.

## Capabilities

- **Access levels.** `Auto` enables automatic review for risky actions (sandboxed on macOS and Linux) and `Full access` disables review and the sandbox.
- **Plan mode.** The Build/Plan toggle switches between build and plan mode.
- **Goals.** Grok Build uses Threadlines' managed goal loop.
- **Revert and fork.** Reverting restores files and rewinds the stored session checkpoints; forking carries context into the new thread.

## Retired Grok CLI

The legacy `grok` CLI driver has been retired and replaced by Grok Build. Existing Grok threads stay readable in read-only mode with actions to continue in Grok Build, switch to another agent with a conversation recap, or continue in a new thread. Threadlines leaves `~/.grok` untouched and continues scanning historical Grok sessions on the Usage page.

# Automatic account switching

If one account resets in 13 hours and another in 5 days and 20 hours, Threadlines can use
the first account while its weekly allowance is still available. Switching is off by default.

## Choose accounts on the computer that runs the thread

1. In **Settings → Providers**, add Claude or Codex accounts of the same provider that share
   chat history. Only include accounts you want to use for the same conversations.
2. Open **Settings → Threads → Keeping going → Switch accounts automatically** and choose
   **Choose accounts**.
3. Toggle the accounts to use together. Optionally expand **Reserve caps** on an account to
   set caps, then save. Selecting just one account applies its caps without switching. Clear
   all selections to turn the feature off.

For an ordinary send from a selected account, Threadlines compares the weekly limits that
apply to the chosen model. The earliest reset wins. A tie keeps the current account when
possible. The other account must support the same model, options and access mode.
Custom models, fallback listings, unverified Codex gateways, and Claude Fast Mode stay on
the account you choose. When an automatic switch changes accounts, the composer updates to
match and the transcript marks the switched turn. If a thread is too busy to switch accounts
(for example, background work or an open approval), Threadlines stays on its current account
when eligible rather than blocking your send. A Claude message with Fast Mode on isn't sent
there, because Fast Mode spends usage credits. Finish the pending work first, or turn Fast Mode
off.

For Claude Fable, a model listing alone doesn't show whether a subscription covers it.
Before switching to another account or a backup for Fable, Threadlines looks for a fresh
weekly Fable allowance with room. It doesn't count paid usage credits as plan allowance.
If a move to another account is refused before the agent starts, **Retry** decides again. It
starts from the account you picked while that is still in the list, or else from the one the
thread was leaving. If your pick itself failed and has since left the list, it stays your
choice, so Retry uses it again. Switching can still choose another account, which has to pass
the check again. An account you pick yourself doesn't need it, whether you send a message or
press **Implement**.

After your message fails or you stop it, you can pick the same model on another account that
shares the chat's history and press **Retry**. This works in a single-agent chat with no
active or usage-limited goal and no unfinished move to a backup. Any Retry button in the chat
uses that account, keeping the original message, attachments and model options. If the
account reaches its cap or the chat can't switch safely, the retry stops. A Claude message
sent with Fast Mode can't change accounts this way, because Fast Mode spends usage credits.

Retrying the same message again stays on that account and repeats the checks, until you pick
another one. If you reload before pressing **Retry**, it still uses the account you picked.
Ordinary sends still use the weekly reset order.

## Reserve part of an allowance

An **Account cap** of 90% leaves the last 10% in reserve. Use **Add model cap** to pick one
of the model-specific weekly limits reported by that account.

By default, each cap lifts five hours before its own weekly reset. If the account resets in
four hours and the model resets tomorrow, the model cap still applies. A short session
reset never releases a weekly reserve. Set **Lift caps early (hours)** to 0 to keep the
caps until reset. The provider's own limits and any separate reserve hooks still apply.

Caps govern the start of a send. They cannot predict what a running turn or another chat
will spend before the next usage reading.

- **Uncapped accounts** (100% account cap, no model caps) fall back to your chosen account if
  usage readings are temporarily stale or missing, unless the account is known to be at 100%.
- **Capped accounts** wait for a fresh usage reading before sending so your reserves are not
  spent blindly. A stale-usage refusal triggers a background refresh automatically so you can
  retry in a moment, or pick another account manually.

## Choose another provider for this chat

When a single-agent chat is idle, pick the new account and model in the message box,
confirm the switch if asked, then send your message. The new provider gets a recap
(described below). That send goes only to your pick, even when both accounts are in
**Switch accounts automatically** and your backup list is empty. The account's caps
still apply. If the chat changes or you reload it, pick the provider again before sending.

If the new provider fails to start, **Retry** tries the same account again. To use another
account instead, pick it, confirm, and press **Retry**. In a chat with an active or
usage-limited goal, send a new message instead.

If you pick a provider during a turn and the switch needs a direct send, the message
box keeps your draft and your choice. Press Send again when the turn ends. Steering
would reach the agent already working, and a queued message cannot carry this switch.
If the latest turn left a plan open, give feedback in Plan mode or dismiss the plan
before switching in Build mode.

## Continue on another provider

The accounts a thread can switch to above keep its model and conversation. When its own account
and all of those are out, it can go on with a different provider instead of waiting for a reset.
This is off until you list one. While one of those accounts is still starting, a new message
asks you to retry in a moment instead of moving the thread.

1. Open **Settings → Threads → Keeping going → Continue on another provider**.
2. Choose **Add backup** and pick a model. Each account can be listed once.
3. Put your first choice at the top with the up arrow.

Threadlines goes down the list and uses the first backup that has room. The new agent starts
from a recap of the thread, as when you pick another provider yourself, so some detail of the
earlier work can be lost. The transcript marks the message **Automatic switch to a backup**.

The recap goes to the backup's provider, which may be a different company. It has the thread's
recent messages word for word, a short log of the agent's steps (commands, edits, searches and
other tools) with some command output, the path of the folder it works in, and up to eight
attached files. Older messages that don't fit are left out.

- **Which threads move.** Only a thread on an account you listed as a backup or chose under
  **Switch accounts automatically**. An account in the second list also moves a thread before
  a send, when a cap or a limit leaves it no room. One that is only a backup moves it once a
  limit with a known reset stops a turn.
- **Its own accounts come first.** Threadlines tries every account chosen under **Switch
  accounts automatically** that shares the thread's history before it looks at the backups.
  After a limit stops a turn, it passes over one whose usage it hasn't read in the last 15
  minutes. A backup that shares the history but isn't chosen there is skipped.
- **Caps still hold.** A backup you also chose under **Switch accounts automatically** keeps
  its caps, and the account in its group that resets first is used.
- **Usage it can't see.** Some providers report no usage. Threadlines tries such a backup
  unless a reading says it is out. Claude Fable is an exception. It needs a fresh weekly
  Fable allowance with room before Threadlines can choose it as a backup.
- **Nothing billed per use.** Accounts and models Threadlines knows are billed per use are never
  picked. That includes OpenCode Zen models with a price, and ones whose price it can't see, such
  as a model you typed in. A Meta account in Muse Code is skipped until Muse shows that it has a
  subscription. Threadlines can't tell how OpenCode's other models are billed, so check that you
  want one used before you add it.
- **Community agents stay out.** Threadlines can't verify their sign-in, so they can't be
  added as backups.
- **It stays there.** Messages already waiting for the account the thread leaves, or for one it
  could have switched to, go to the backup too. If the thread leaves the backup's provider
  before the backup takes it, they go to the account you picked for them. A thread doesn't
  return to its first provider when that provider's limit resets. List that provider too if
  threads may go back when the backup runs out.

Rooms, scheduled runs and threads with an unfinished goal stay on their provider. So does a
thread that is busy, such as one with an open approval. A move the backup hasn't taken yet
ends when you add an agent or revert, and when a scheduled run starts. The thread then goes
back to the account it left. Sending a message on another account ends the move too. If
messages are waiting when a limit stops a turn, the thread doesn't move right then, to a
backup or to another account. It can still move when you send something or **Continue at
reset** comes due.

## When a turn hits a limit

If the provider reports a usage limit with a known reset, Threadlines tries another eligible
selected account right away, at most once per account in that sequence, even across restarts.
Stop, **Cancel automatic switch**, a new message, or moving the thread cancels a pending or
preparing switch. If you press Stop or **Cancel automatic switch** while a backup on another
provider is starting, the thread goes back to the account it was leaving. Your next message can
go to a backup again if that account still has no room. **Retry**, shown when a message of yours
started the move, stays with the provider the thread went back to. **Continue at reset** stays
independent.

If background work is still running when the limit stops the turn, the switch waits for it,
because changing accounts would end that work. The notice above the message box says so. The
thread switches when the work ends. Pressing Stop or **Cancel automatic switch**, or moving or
archiving the thread before then, cancels the switch. The thread also stays on its current account
if the limit resets first. With **Continue at reset** off, a request from another thread fails
right away instead of waiting for that work.

**Cancel automatic switch** leaves the background work running and **Continue at reset** as it
was. If another account of the same agent has room, the notice then offers to move the thread
there right away. Moving by hand ends the background work, so do it when that work never ends by
itself, such as a dev server.

With **Continue at reset** on, a switch between accounts that fails before sending can still
wait for the original reset. A move to another provider that fails while starting shows the
error with **Retry** instead. Retry, or a new message to the same backup, checks that the backup
is still listed, isn't billed per use and has room before it sends. If a retry comes due and
usage is stale, or still at a cap with no backup that has room, Threadlines checks again in five
minutes. At startup it gives selected accounts and backups up to 90 seconds to finish their
first usage checks.

Switching applies to single-agent conversations, including compatible local child requests.
It leaves rooms, active goals, scheduled runs, outside requests and threads awaiting a
move on their existing paths. Accounts you leave unselected keep their manual controls.

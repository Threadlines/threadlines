# Automatic account switching

If one account resets in 13 hours and another in 5 days and 20 hours, Threadlines can use
the first account while its weekly allowance is still available. Switching is off by default.

## Choose accounts on the computer that runs the thread

1. In **Settings → Providers**, add accounts of the same provider that share chat history.
   Only include accounts you want to use for the same conversations.
2. Open **Settings → Threads → Keeping going → Switch accounts automatically** and choose
   **Choose accounts**.
3. Select the accounts to use together. Set any caps, then save. Selecting just one account
   applies its caps without switching. Clear all selections to turn the feature off.

For an ordinary send from a selected account, Threadlines compares the weekly limits that
apply to the chosen model. The earliest reset wins. A tie keeps the current account when
possible. The other account must support the same model, options and access mode.
Custom models, fallback listings and Claude Fast Mode stay on the account you choose.
For a selected account, Threadlines stops if it can't verify the session or resume the
conversation directly. Check the account in **Usage** before retrying. While the agent
is working, queue follow-ups or wait for it to finish.

## Reserve part of an allowance

An **Account cap** of 90% leaves the last 10% in reserve. Use **Add model cap** to set a
separate limit for a model family that has its own weekly reading, such as Fable. Use the
family name shown in **Usage**.

By default, each cap lifts five hours before its own weekly reset. If the account resets in
four hours and the model resets tomorrow, the model cap still applies. A short session
reset never releases a weekly reserve. Set **Lift caps early (hours)** to 0 to keep the
caps until reset. The provider's own limits and any separate reserve hooks still apply.

Caps govern the start of a send. They can't predict what a running turn or another chat
will spend before the next usage reading. Check **Usage** if a selected account can't send.
Threadlines skips accounts with missing, ambiguous or stale readings (ten minutes or older).
A partial Claude reading can update the meters, but switching waits for a full list of
model limits. If no account qualifies, choose another account or retry when readings update.
If your CLI never reports that list, deselect the account to use it manually. This also
turns off Threadlines caps for that account.

## When a turn hits a limit

If the provider reports a usage limit with a known reset, Threadlines can continue the turn
on another selected account. It tries each eligible account at most once in that sequence.
You can cancel a pending switch or send a new message. The transcript identifies an
automatic switch, including one made when a restart resumes work. Stop cancels the
switch while it is being prepared. **Continue at reset** is a separate choice.

With **Continue at reset** on, a switch that fails before sending can still wait for the
original reset. If the retry comes due and usage is stale or still at a cap, Threadlines
checks again in five minutes. You can cancel while it waits. At startup it gives selected
accounts up to 90 seconds to finish their first usage checks. A switch alone never turns
on a later reset retry.

Switching applies to single-agent conversations, including compatible local child requests.
It leaves rooms, active goals, scheduled runs, outside requests and threads awaiting a
move on their existing paths. Accounts you leave unselected keep their manual controls.

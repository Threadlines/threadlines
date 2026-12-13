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
when eligible rather than blocking your send.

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

## When a turn hits a limit

If the provider reports a usage limit with a known reset, Threadlines tries another eligible
selected account right away, at most once per account in that sequence, even across restarts.
Stop, **Cancel automatic switch**, a new message, or moving the thread cancels a pending or
preparing switch. **Continue at reset** stays independent.

With **Continue at reset** on, a switch that fails before sending can still wait for the
original reset. If a retry comes due and usage is stale or still at a cap, Threadlines
checks again in five minutes. At startup it gives selected accounts up to 90 seconds to
finish their first usage checks.

Switching applies to single-agent conversations, including compatible local child requests.
It leaves rooms, active goals, scheduled runs, outside requests and threads awaiting a
move on their existing paths. Accounts you leave unselected keep their manual controls.

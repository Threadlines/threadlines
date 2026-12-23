# After the first answer: next steps, a short list, and the next day

Step 3 of the onboarding work. Step 1 fixed setup, step 2 made one start screen. This covers what a new person sees after their first answer, and when they come back on a later day.

Goal: more people send a second message, try a second agent, and come back.

## Who sees it

Only a new install, on the device that sent its first message. The send path marks it when `selectIsFirstChat` is true, this device has never sent a message (`threadlines:first-message-sent:v1`) and no archived thread has one. It ends after 14 days, and each part can be closed for good. Other installs never get the mark, so nothing changes for them.

The mark lives in `ClientSettings.gettingStarted` (per device; a file on desktop, localStorage in a browser), next to the GitHub star prompt's fields:

- `startedDay`: local day of the first message
- `environmentId`, `threadId`: the first thread
- `done`: which list items are done
- `closed`: which parts were closed for good (`next_steps`, `list`, `schedule_tip`)
- `lastDay`: the last local day the app was launched

Two windows merge their changes: the first start wins, and `done` and `closed` only grow. The rules are in `apps/web/src/gettingStarted.ts`.

## 1. Next row

One quiet row in the composer's existing `stackedAbove` slot. It shows in the first thread only, while that thread has one or two messages from the user, once the latest turn is `completed`, settled and not waiting on background work, with nothing else asking for the user (the same rules as `showThreadActionReview`), and an empty message box.

- **Follow-up**, only when the first message was one of our suggestions and the thread has one message. "Find a small bug" gives "Apply the fix". "Review recent changes" gives "Fix what you found". "Explain this project" gives "Find a small bug". If the turn already changed files, it is "Test the change" instead. It goes through the normal send. The predicted next message (gray text in the box) is hidden while this button shows, so there is one suggestion at a time.
- **Ask another agent**. With a second agent ready: "Ask Codex to check this". It adds that agent with `thread.participant.add`, waits until the thread lists it, then sends "Check the last answer. Say if anything is wrong or missing. Don't change any files." to it through the normal send. If the user typed something while the agent joined, nothing is sent and their words stay. A muted line under the buttons says the agent joins the thread, and that messages there can't be reverted after that.
- With no second agent ready: "Add a second agent" opens a dialog with the setup page's agent rows (install, turn on, sign in). The dialog stays open, and its button becomes "Ask OpenCode to check this" once an agent is ready and any data-sharing choice is made. Nothing is sent without a click. Hidden for a thread on another computer, because installs act on this one.
- Hidden when rooms are off, and in a thread that is already a room.
- An X closes the row for good.

## 2. Short list in the sidebar

At the end of the thread list, after the last row, so no row moves. Both sidebars. Four items, each a button that does the thing:

1. Get a first answer (ticks when a turn completes)
2. Have a second agent check it (ticks when an added agent finishes a turn, not when it joins; opens the first thread with the dialog)
3. Start another thread (ticks at two threads with a message from the user)
4. Connect your phone (ticks when a phone or tablet has signed in; opens Settings, Connections; left out for a session that isn't the owner)

Ticks are stored, so archiving a thread doesn't untick one. When the last one ticks, the list stays until the next launch rather than vanishing under the pointer. An X closes it for good.

## 3. The next day

Today a launch always reopens the last thread. For a new install, the first launch on a later day opens Home instead, with "Pick up where you left off" above the map. Later launches that day, all launches after the 14 days, and launches with nothing to pick up or no project reopen the last thread as before. A window left open overnight is never moved. A launch from a folder still opens that folder, and opening a thread's own address opens that thread.

Up to three of the user's own threads they last wrote in before today (not wrapped, started by an agent or scheduled), those waiting for the user first, each with one action:

- "Waiting for your answer": Reply. An approval, a plan or a failure says so and has Open.
- "2 files changed, not committed": Review, opens the thread on its uncommitted changes. The diff rather than Source Control, which closes itself on a phone. Shown only when the thread changed files itself (`cumulativeDiffStat`) and its checkout is dirty now (`useGitStatus`, local only, one read per checkout). Threads that share a checkout: only the latest one says it.
- An unsent message in the box: Continue
- Otherwise "Last message yesterday": Open

Above the message box, one suggestion for the selected project when it is a Git repository: "What changed here since yesterday?" (or the date, when it was longer ago).

One tip under the threads, when no scheduled task exists: "Check this project every morning", with Set up and an X that closes it for good. Set up opens the new scheduled task page with the project, a prompt and daily at 9:00 filled in (`newTaskPrefill.ts`). Nothing is created until the user saves.

## Anonymous events

Names and counts only, never text, paths or project names. Sent through `server.recordSetupEvent` behind a new capability `nextStepsTelemetry`, so an older server never gets a kind it can't decode. New kinds: next row shown and clicked, list step done and list closed, pick up shown and clicked. Documented in `docs/telemetry.md`.

## Tests

Who gets it (and that an existing install never does), the follow-up choice, the check request going to the added agent and not the first one, a failed add sending nothing, each list item, the launch choice by day, the row states, and the scheduled task being prefilled but not saved.

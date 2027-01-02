/**
 * The app guide's topics: short pages on
 * how Threadlines works, for agents answering a user's questions about it.
 * Places are named as `{place:<id>}` and become their path and link when the
 * guide answers; a test fails on an id the catalog doesn't know.
 *
 * Keep each under ~250 words, in the words the screen uses. A change users can
 * see updates its topic (AGENTS.md, "Hit every surface"). `themes` runs
 * longer: it carries the theme file format and art rules, shared with the
 * theme tools (themes/themeGuide.ts).
 */
import { THEME_FILE_EXTENSION } from "@threadlines/contracts";

import {
  THEME_ART_CONTRACT_GUIDE,
  THEME_ART_RULES_GUIDE,
  THEME_DESIGN_GUIDE,
  THEME_FORMAT_GUIDE,
} from "../themes/themeGuide.ts";

export interface GuideTopic {
  readonly id: string;
  readonly title: string;
  /** Words users say for it, for the guide's search. */
  readonly keywords: ReadonlyArray<string>;
  readonly body: string;
}

export const GUIDE_TOPICS: ReadonlyArray<GuideTopic> = [
  {
    id: "threads-and-worktrees",
    title: "Threads and worktrees",
    keywords: [
      "thread",
      "worktree",
      "existing worktree",
      "pick up",
      "import",
      "branch",
      "checkout",
      "setup script",
      "cleanup script",
      "port",
      "ports",
      "wrap",
      "archive",
      "restart",
      "general chats",
    ],
    body: `A thread is one conversation with an agent in a project. Threads are listed in the sidebar; one that needs you, finished or failed says so there. In a narrow window the sidebar floats over the thread instead of sitting beside it: the sidebar button at the top left, or Cmd+B (Ctrl+B on Windows and Linux), opens it, and picking a thread or clicking the thread puts it away. A thread you scrolled up in opens where you left it when you come back, until Threadlines reloads; one that finished, failed or needs you since then opens at the end.

The project picker at the top of the sidebar lists projects A to Z. The sliders button beside it groups threads by project or computer and sorts them by recent activity, newest, oldest, title, or a custom order. In the custom order you drag rows to arrange them, or use Move up and Move down in a thread's menu, and only you move a row; new threads go to the bottom, a group keeps its place when its top thread goes, a new group goes last, and the same button can reset the order. Pinned threads stay above a thin line in every sort, under a project's lead chat, which comes first. When the list is grouped, drag a group's header to move the whole group, in any sort; its menu has Move up, Move down and Use automatic order. These orders are kept per device, so a phone has its own.

To keep related threads together, put one under another: drag its row onto the other thread, or pick Put under another thread… in its menu (press and hold the row on a phone). Drag it between the threads there, or use Move up and Move down in its menu, to order them. This only arranges the list. The thread keeps its project, agent and conversation, and the agent of the thread above gets no say over it. A line joins a thread to the ones its agent started; one you put there has no line, and shows its project's icon when it is from another project. To take it out, drag it to the bar at the foot of the list or pick Make it its own thread in its menu. Both threads have to be on the same computer, and threads go one level deep. That computer keeps the arrangement, so all your devices show it.

{place:threads.yourTurnSidebar} picks between "One list" (the default, described above) and "Your turn first". The second splits threads into three sections: Your turn (a question, an approval, a failure, a plan or a finished turn you haven't read), Working and Idle. Your turn puts approvals, questions and failures first, then plans, then finished turns, with the longest wait first. Working and Idle keep your sort. Lead chats and pinned threads stay at the top of whichever section they're in. Idle shows those and the three other threads with the latest activity, counting when you opened them; Show more under it brings the rest. Click a section's header to fold it. With more than one computer, the sliders button can group the threads in each section by computer. This setting is per device.

A new thread starts either in the project folder as it is, or in a worktree of its own: a separate git checkout on a new branch, so its changes stay apart until you merge them. You pick per thread in the composer; the default is {place:threads.startIn}, and new worktrees branch from {place:threads.worktreesFrom}. A project's setup script runs once in each new worktree, in the background: its terminal opens on its own only if the script fails, or if the shell can't report how it ended. The agent can check setup_status while it works. For shells that report completion, the result includes the exit code and recent output on failure.

Each worktree gets ten ports of its own, so an app can run in several worktrees at once. Threadlines tells the agents in a worktree its ports. For the app to use them everywhere, open Worktree ports in the menu of the project's actions, at the top right of a thread, or press Set up ports in the notice a terminal shows when a port is taken. There, list the variables the app reads its ports from. Threadlines suggests names from the project's .env files. {port} stands for the worktree's first port and {port+1} for the next. Terminals, actions, checks and agent sessions that start in a worktree after you save get those variables. They always get THREADLINES_WORKTREE_PORT, even before you save. The project folder keeps the app's usual ports. Vite doesn't read PORT on its own. In its config, set server.port to Number(process.env.PORT) || 5173.

An action with "Run before deleting a worktree" on is the project's cleanup script, for example to stop a database the worktree started. A project can have only one. It runs in the worktree's folder with the same variables before you or automatic cleanup deletes the worktree. If it fails or takes over 2 minutes, the worktree stays. Delete anyway deletes the worktree without running the script.

Click the project name in "What's next in …?" to choose where to start a thread. Both Switch project and Home's Aim at a project list projects A to Z, while Home's workspace map and the default new-thread project keep recent activity first. A long list has a search box that matches project names and folders. Pin a project to keep it at the top. Drag rows or use Alt+Up and Alt+Down to set a custom order for the project picker on this device. Reset to automatic order goes back to A to Z.

A repository can already have worktrees that Threadlines did not make (git worktree add, or another app). Right after such a repository is added as a project, the new-thread screen lists them under the message box with a checkbox each, and "Add N threads" makes a thread for every ticked one, named from its branch; nothing runs until you send a message there. After that the screen shows only a count beside the recent threads ("4 worktrees"); opening it lists them with Work here, which points the thread you are about to start at that worktree, Add as threads…, and Hide for this project. The Workspace picker under the message box lists the same worktrees under Existing worktree, and the command palette has Add existing worktrees as threads…, which also brings a hidden count back. A thread in one of these is a guest: no setup script runs, the branch is not renamed, deleting the thread never offers to delete the folder, and undoing a turn only undoes that thread's own edits. Worktrees a thread already works in are left out. The computer's server needs to be on a version that has this; with an older one none of it shows.

The agent and model a new thread starts with is {place:threads.agent}. You can switch model or agent at any time from the model button in the composer, which also holds the agent's effort. Beside it sit Build or Plan (one click switches, as does Shift+Tab in the message box; default {place:threads.mode}) and the access level (default {place:threads.access}); on a narrow window they show just their icons, and on phones both live in the model button's panel instead.

While an agent works, {place:general.followUpDelivery} sets how a message goes by default (Steer now adds it to the reply in progress, Send when done holds it for the next one), and the arrow beside the send button overrides it for the current thread. On an iPhone or Android, Return starts a new line. Tap the send button, or press Cmd+Enter (Ctrl+Enter on Android) on a physical keyboard, to send with the selected option. Everywhere else, Enter sends with the selected option and Cmd+Enter (Ctrl+Enter on Windows and Linux) sends that one message the other way. Queued messages sit above the message box, where you can steer or send one immediately, move it back to edit, or remove it. One that another thread's agent queued can be steered or sent early too, but not edited or removed; Stop cancels it.

To use a picture from the chat in another thread, drag it onto that thread's row in the sidebar or into its message box. It's added to the draft there, in any project, and nothing is sent. The … button on the picture (or press and hold it on a phone) has Add to another thread…, Copy picture and Save picture…. Pictures and files from other apps can be dropped on a row too. The X on a picture in the message box takes it out of the draft. Remove from chat…, in the menu of a picture you sent, deletes it from that chat on every device once the agent finishes. The agent has seen it already and its provider keeps it in its own history, and copies in other threads stay.

An agent's work shows as a row of bars under its name, one bar per step, grouped by update (a message from the agent and the steps after it). Full-contrast bars are edits, red bars are failed steps and amber bars are warnings. A very long update shows a sample of its bars. Another agent it asked for a review or an answer gets its own bars beside its logo. The line under the bars counts files edited, steps failed and warnings, and reports how the last checks went; click or tap files, failed steps or warnings to list them. While the agent works, the current update shows in full with its newest steps and the two before it shorten to two lines. Click or tap a shortened update, or its bars, to open it with its steps. Your next message folds the updates away and leaves the answer under the bars. Click or tap the updates (or steps) button beside the agent's name to show them again. Messages of 800 characters or more, and messages with a picture, code, a table or a quote, never fold. Most agents are told to quote what they ask you to do or leave alone while they work. Your messages, questions the agent asked, sign-ins, the agent's own errors, started threads, schedules, pages, plans and cards always show. Nothing folds while you are scrolled up, have text selected or have a step open; past the first three new steps of each update, the rest wait behind a line such as 12 more steps, which opens them. This is on by default for every agent. Turn off {place:general.progressNotes} to keep every message and step group in the chat.

When a reply is waiting for you, including one from a scheduled run, the empty message box can show a suggestion in gray. Press Tab or tap Use to fill it in. Press Escape to dismiss it. You can change each provider's settings under Configuration.

{place:providers.claudeSuggestions}, {place:providers.fxSuggestions} and {place:providers.acpRegistrySuggestions} show suggestions the agent sends. {place:providers.antigravitySuggestions} uses the agent's suggestion when available. With Google sign-in, it can also ask a fast Gemini model for one.

{place:providers.codexSuggestions} and {place:providers.opencodeSuggestions} use one extra request per eligible reply. They pause at a usage limit. By default they run on confirmed personal ChatGPT plans, OpenCode Go plans and free Zen models. Other accounts or models need {place:providers.codexMeteredSuggestions} or {place:providers.opencodeMeteredSuggestions}. Your provider may charge for these requests.

{place:providers.piSuggestions} and {place:providers.museSuggestions} start off. Pi asks the current model for a suggestion. Muse uses an experimental request to choose a next step. Both can count toward your usage.

A goal (type /goal and what to reach in the message box, or open Set or edit goal in the command palette) keeps the agent working toward it across turns; the bar above the message box shows its status, progress, elapsed time, and pause, resume, or clear controls. Codex, Claude (Claude Code 2.1.296 or newer), and Antigravity use their native goal modes. OpenCode, Muse Code, Pi, Grok Build, fx, and community ACP agents use Threadlines' managed goal loop, which sends follow-up rounds until the agent marks the goal complete or blocked (pausing after 25 rounds or on Stop or restart). Codex and managed goals support pause and resume and pause by themselves while the thread waits for your answer on a card (approvals, settings, secret keys, commands, schedules, non-blocking questions) or for threads it started to report back, so they don't spend turns asking whether you answered yet; the bar says why, and the goal carries on once the wait is over. Pausing, resuming or clearing it yourself in between is yours to keep. Codex, OpenCode, Muse Code, and Pi also support token budgets. Claude and Antigravity goals have no pause or token budget and carry on until complete, blocked, or cleared. A Claude goal can also name its own limit, such as "or stop after 20 turns" (Claude Code 2.1.354 or newer). If that limit ends it first, the bar says Stopped at its limit with Claude's reason. Update the goal to start it again.

When Claude or Codex asks multiple-choice questions, a card takes the place of the message box. Besides answering, you can Skip a question, close the card with its X (the agent goes on without answers), or choose Reply in chat: the message box comes back, and the next message you send, text only, is your answer. The agent is told exactly which you did. Questions from other agents, such as a yes/no confirmation, still need an answer or Stop.

When a thread is done it wraps up and moves to the Wrapped shelf at the bottom of the sidebar; {place:threads.whenDone} says when that happens on its own. A thread waiting on threads its agent started can't be wrapped up until they report back. An agent coming back later (a check-back) doesn't keep a thread out of Wrapped: the thread returns to the list when the agent does. Old threads can be archived for you: {place:archived.cleanup}. {place:sourceControl.worktreeStorage} can free space from idle threads with clean, merged Git worktrees. Threadlines keeps the conversation and the exact commit. Your next message restores the checkout. If the thread ran setup here before, Threadlines starts the same setup command in the terminal. If the command changed, review it and run it yourself. Automatic protects the last 14 days of work and 15 recent checkouts per disk (5 below 10 GiB free). Save space protects 7 days and 5 checkouts (2 below 10 GiB). Manual keeps thread worktrees, and so does a project with a cleanup script. {place:sourceControl.autoCleanupWorktrees} separately handles worktrees that no thread uses. Ignored files block both cleanups. With {place:sourceControl.rebuildDependencies} on, installed packages, build output and tool caches no longer do, but any other ignored file, such as .env, still keeps the worktree. A thread restored without its packages says so, and its agent is told to install them again if the project has no setup script.

General Chats are chats with an agent that aren't tied to a project. By default they have their own page in the left bar, with a New chat button over the list. With {place:threads.generalChats} set to Section in Threads, that button leaves the left bar and the chats sit in a General chats section at the bottom of the thread list, under Wrapped: its header opens and closes it and has its own New chat button, and the Threads button counts what the chats need and are doing. Old General Chats links then open Threads with the section open. Each device keeps its own choice.

When Threadlines quits, updates or crashes, an agent working on something the user asked for picks it back up on the next start. So does one working on a scheduled or event task. An agent working on a request from another thread's agent picks it back up too, and the thread waiting on that request keeps waiting for the answer. The chat shows a line with "Threadlines restarted, picked back up at" and the time. Opening that line shows the message Threadlines sent the agent. The message tells the agent to check before repeating anything, and after a normal quit it names the commands Threadlines stopped. A turn waiting on an approval or a question stops with a note instead. So does a turn started by an outside agent or a thread on another computer. A turn also stops with a note if restarts cut it off three times in five minutes. {place:threads.continueAfterRestart} turns this off.`,
  },
  {
    id: "question-cards",
    title: "Answering a question",
    keywords: ["question", "dialog", "input", "multiple choice", "multiselect", "select all"],
    body: `Cards marked "Select one or more" let you pick several answers. Click a checked option to remove it. Typing your own answer replaces your picks. Submit sends your answers. Closing the card discards all your picks, including answers to earlier questions. The sidebar shows "input" beside the timer while the agent keeps working. A pending approval takes priority.

On an ask_choice card, you can start on your phone and finish on your computer. Paired devices viewing the same card see picks and skips right away, and typed answers after a short pause. The host keeps the latest edit to each question in memory. Submitting or closing the card clears the draft, as does restarting the host. The agent only receives your response when you send it or close the card.

Where the chat offers ask_choice, the agent can ask a question and continue working. Use one group in mode "one" for alternatives and a separate "many" group for compatible picks. Use mode "text" when the user should type the answer, such as a name or a measurement: it takes no options or reason, and the card shows only an answer box. Leave out a separate "None" option. Users can type "none" in the custom answer field. Mark recommended options and give a short reason. If one answer limits another, ask the first question and wait for the reply before offering the remaining valid choices. The tool only posts the card. A reply arrives as a user message, which can wait for the next turn.

Codex agents can use ask_choice with mode "many" for multiple picks. Native Codex questions allow one choice per question. Recommendations never count as answers.`,
  },
  {
    id: "access-levels",
    title: "Access levels",
    keywords: ["access", "permissions", "approval", "sandbox", "full access", "auto", "supervised"],
    body: `Each thread runs at an access level, picked from the access button beside the model button in the composer (on phones, in the model button's panel). {place:threads.access} sets the default for new threads:

- Supervised: asks before commands and file changes.
- Auto-accept edits: edits run without asking; other actions ask.
- Auto: no routine prompts; a safety check reviews risky actions.
- Full access: no prompts or sandbox. For trusted repos only.

In Auto, Claude's safety check goes by what you wrote. What Threadlines adds to your message, such as terminal output, file selections, highlighted text, page elements, review comments, issues and check output, is marked as not your words, so the check does not treat it as your approval. Messages and answers from other agents and threads are marked the same way, so the check does not count their words as your approval. This needs an up-to-date Claude Code. Text you paste into the message box yourself is not marked.

Some agents lack a level; they run at the next safer one they have, and the composer shows what actually applies. Threads started for you by other means never get more than they were allowed: a thread an agent starts gets at most its parent's level, one another computer starts gets at most what that link allows ({place:fleet.worksWith}), and an outside agent starts, messages or answers only in threads at or under the most access you approved for it ({place:connections.agentsUsingThis}), an assistant the same ({place:connections.assistantsUsingThis}).`,
  },
  {
    id: "rooms",
    title: "Rooms: more than one agent in a thread",
    keywords: ["room", "multiple agents", "reviewer", "second opinion", "hand off", "teammate"],
    body: `A room is a thread with more than one agent: for example one agent doing the work and another reviewing it. Rooms are turned on with {place:threads.enableRooms}; {place:threads.room} sets which agents new threads start with.

You add and remove agents at the top of the model button's panel in the composer: one pill per agent, the picked one being who your next message goes to (typing @ and picking an agent does the same). The model and effort under the pills are that agent's. Pointing at a pill turns its icon into ⋯, a menu to rename the agent, make it the main agent, or remove it; a right-click, or a long press on a touch screen, opens the same menu, and a double-click renames.

One agent at a time can edit the shared checkout. Agents in a room can ask each other a question on the side, ask for an independent review of the changes, or hand the next turn to another agent. Up to three agents can answer on the side at once, one answer each, so you can ask a second agent while the first is still answering, and an agent can ask two or three for a review of the same changes in one go. Agents can ask and hand off to each other as often as the work needs, without you writing in between; Stop ends the back and forth.

Independent reviews run in the background by default. Open a review in the chat to follow its progress. Each reviewer sends its answer as soon as it finishes. Codex and Claude can review on every platform. On a Mac, managed Antigravity can also review in an isolated session when the system sandbox and sign-in support it. Cursor, Pi and OpenCode can review a copy of the changes without access to the checkout when their text generation supports it. If a reviewer is unavailable, the others can still start.

Whether the thread's agent may bring in another model on its own is {place:threads.agentInvites}: Off, Ask me first (a card asks you each time), or Without asking. Bringing in another provider's model spends that provider's quota.`,
  },
  {
    id: "agent-threads",
    title: "Threads agents start",
    keywords: [
      "child thread",
      "subthread",
      "thread_start",
      "thread_wrap",
      "thread_peer_send",
      "thread_peer_inbox",
      "quiet message",
      "thread_request_action",
      "thread_archived",
      "unarchive",
      "delete thread",
      "spawn",
      "parallel",
      "delegate",
    ],
    body: `An agent can start threads of its own to work in parallel, and message, read, stop or wrap them up. Each started thread shows under its parent in the sidebar; its final reply comes back to the parent as a message, which wakes the parent's agent. A message to a thread that is working waits until its turn ends, unless the agent steers it into that turn; you can also press Steer now on one that waits. The parent and the threads it started also show as a row of tabs under the chat header, on the parent and on each of its threads: a click opens that thread, with its own message box and draft. When two or more of the threads start their titles with the same topic ("Pull Station: ..."), their tabs and their rows under the parent in the sidebar leave it out, and hovering one shows the full title. The row lists the threads the sidebar shows under the parent; one the user made its own, or whose parent is wrapped, has no row.

Once a thread it started has finished, the agent can wrap it up itself (thread_wrap), so you don't have to. It moves to Wrapped as with your own Wrap up, and its answer counts as seen. You can reopen it, and it comes back by itself when it gets new work. A thread still working or waiting for you isn't wrapped up.

When you ask, the main agent can request Archive or Delete for this chat or another local chat in this project, or Restore or Delete for an archived chat (thread_request_action). It can look up archived titles and IDs with thread_archived. These tools require an interactive session with its own tool connection and thread tools enabled. After the reply, review the named chat and any affected children. Nothing changes until you confirm. Delete leaves child chats and files intact. New work can invalidate the request. Open {place:archived.threads} for manual restores.

A thread that takes another turn on its own after its answer went back (a check-back woke it, or a reviewer it asked replied) wakes its parent with that reply too, and then wraps up by itself. A thread the agent stops with thread_stop wraps up by itself too, and its check-backs end, as with your Stop.

{place:threads.agentThreads} decides this: Off, Ask me first (a card in the chat lists the threads and you decide), or Automatic. The same setting covers agents creating or changing scheduled tasks. There's no limit on how many threads an agent starts or how many messages it sends them, so an agent can keep a team of threads going for hours without you writing. Stop on a thread stops its agent and every thread under it that is still going (including a thread it started without report back until you write in it, and any thread that only holds a check-back); "Stop N working threads" in the thread's menu and the Stop button on the family tab row stop those threads while leaving the thread itself running. A thread can't be reverted while threads under it are still going.

A started thread works in a worktree of its own; in a project without git it shares the project's folder. With {place:threads.agentThreadsShareWorktrees} on, an agent can instead put a thread in a checkout that already exists: its own, or that of a thread it started. The new thread sees the files as they are there, uncommitted changes included, which suits a reviewer for work another thread just finished. An agent can also move an idle thread into such a checkout with a message, and the thread keeps its conversation. The thread the checkout belongs to must not be working at that moment. No worktree or branch is made and the project's setup script does not run. The two threads then share one set of files, so only one should work at a time. The thread's row under the message box reads Shared worktree. This works on one computer only, and not for threads an outside agent starts.

A started thread gets at most its parent's access level, or a lower one the agent asks for, and the parent's model unless the agent picks another. On a model already in the room it runs at the reasoning you set for that agent there, unless the agent or you name another level; the approval card shows the level. With computers linked in Fleet, an agent can also start a thread on another computer, if that computer allows it ({place:fleet.worksWith}).

A thread on another computer stays under its parent on both computers and shows how it is doing there, even after its answer came back. Once its answer reached the parent it wraps up and moves to Wrapped like any other, unless someone picked it up again there. Its row has Wrap up (and Reopen in Wrapped), which applies on both computers. Clicking its row or its tab opens it read through the link, even when this app isn't connected to that computer: you see what was asked and what its agent answered, but not its tool steps, and you can't reply there. Connect this app to that computer to work in it.

An agent can also request a message to an independent thread on this computer. In the sending chat, open + and choose "Chat to message". Search by chat or project name, pick a chat and tell your agent what to send. The chip gives your agent the destination IDs without sharing the other chat's messages. The approval card shows both project names for a cross-project send, the recipient, the text and the delivery mode.

Approve in the sending chat from the host's desktop app or a phone paired directly with this host. Allow once sends this message. For a destination in another project, "Allow this session" covers only that destination chat. A different chat asks again. Within the sender's own project, the session grant covers eligible chats there. Both grants cover wake and quiet messages within the approved access. You can deny the request wherever the card appears. A wake message starts an idle recipient or queues for its next turn. A quiet message stays in the recipient's inbox for its next turn. Replies stay in the recipient's chat.

Quiet notes stay in the recipient's Quiet messages list. If an inbox read is interrupted or you revert the turn that received a note, open that list or ask the recipient to read its inbox again.

A project's lead chat is a thread set up to coordinate the project; see the lead chat topic.`,
  },
  {
    id: "reading-chats",
    title: "Agents reading your other chats",
    keywords: [
      "thread_search",
      "thread_read",
      "read other chats",
      "search chats",
      "find a chat",
      "chat history",
      "past conversation",
      "another project",
      "another computer",
    ],
    body: `An agent can find and read your other chats: name one, describe what you remember, or ask about all of them. It reaches every project, General Chats and archived chats, on this computer and on linked ones. Its answer links the chats it used and says what it couldn't check, such as a computer that is offline or on an older version.

{place:threads.agentChatReading} decides whether agents on this computer can read your other chats here: Off, Ask first or Allowed. While {place:threads.agentThreads} isn't Off, an agent reads chats in its own project without asking. For agents on a linked computer, Read chats in {place:fleet.worksWith} decides, on the computer that has the chats.

With Ask first, a card in the asking chat lists the chats it wants, by computer and project, and names the AI provider that would get their text. Tick the ones to allow. In the meantime the agent reads the chats it already can, and gets a message once you allow more. A permission covers those exact chats, new messages in them included, for that one asking chat and AI provider, for 24 hours. The agent isn't told anything about a chat you didn't allow, and doesn't ask for it again until you write in the asking chat. The settings row lists the agents that can read chats now, each with Remove.

You can allow chats, or loosen either setting, from the Threadlines desktop app or a paired phone or tablet. A browser can only decline or tighten, since an agent could be using it. To allow chats on a linked computer, use that computer or an app connected to it.

Reading never wakes the other agent, restores an archived chat, or lets the asking agent send messages, run commands or approve anything in it. Chats started by another computer's agent, or moved here and not written in since, can't read other chats. An agent working for an outside app reads only in the projects you gave that app.`,
  },
  {
    id: "lead-chat",
    title: "Lead chat",
    keywords: [
      "lead chat",
      "lead",
      "coordinator",
      "project lead",
      "orchestrator",
      "drop work",
      "threads panel",
      "project threads",
      "board",
    ],
    body: `Each project can have one lead chat: a thread you drop work into (a bug, a stack trace, a list of tasks). Its agent answers small questions itself and starts threads for new work. Those threads show under the lead in the sidebar and report back to it, and it tells you what finished and what needs you.

Any thread can be the lead. The first time a thread in a project with no lead starts threads of its own, a line under its tabs offers to make it the lead; close it and it doesn't come back for that project. Or use "Make this the lead chat" in a thread's menu (right-click its row, or click the title above the chat), or the command palette. The project's menu in the project picker has Open lead chat, or New lead chat, which starts a thread in the project folder and makes it the lead. "Go to lead chat" in the command palette opens it.

Like other independent threads, the lead can use thread_peer_send to ask to message an eligible thread. To choose a chat in another project on this computer, use "Chat to message" in the + menu. The sending session's approval applies. The recipient answers in its own chat.

When an agent asks to start several threads, the card has a checkbox per thread, so you can start some and leave the rest; the agent is told which.

Only one thread leads a project; making another the lead replaces it. "Stop using as lead chat" turns it back into an ordinary thread, and the threads it started stay with it. Archiving or deleting the lead ends it. A lead can't move to another computer, and each computer keeps its own lead for a project.

The lead's row sits at the top of the sidebar with a crown, says Lead where the project name goes, and never wraps up on its own. {place:archived.autoArchive} leaves it alone, as it does a pinned thread. The chat shows a Lead chat label beside the title, or, once it has started threads, the family tabs with the lead first. Hovering the label or the Lead tab, or tapping it, says what a lead does and offers Stop using as lead chat.

The Threads tab in the right sidebar shows the project's threads on every computer you can see, grouped as Needs you, Ready for review, Working, Landing, Idle and Done. Open it from the sidebar's list of panels or its + menu, on any thread of the project. A thread you wrapped up goes under Done (for 7 days, closed until you open it) unless its pull request is still open, which keeps it under Ready for review or Landing. Ready for review says what the pull request waits on, as the Pull requests page does. Click a row to open the thread, or right-click it for the thread's menu. The top line counts what needs you and what's working, with a Lead chat link when you're on another thread.

The lead's agent is told its role at the start of every turn, and when you give it a goal. It needs {place:threads.agentThreads} to be on, and an agent that can't use the thread tools says so. General chats, a thread another thread still owns, and threads from another computer or an outside agent can't be the lead.`,
  },
  {
    id: "linking-computers",
    title: "Linking computers (Fleet)",
    keywords: [
      "fleet",
      "link",
      "computer",
      "pc",
      "mac",
      "windows",
      "remote",
      "another machine",
      "move",
      "transfer",
      "shut down",
    ],
    body: `Fleet, in the left bar, lists the computers this app knows. Use + at the top of its Computers list to link another computer running Threadlines. Until there is one, the All computers page also offers Connect to a computer, with the address to get Threadlines on it, and Connect your phone until a phone is connected. Right after a computer connects, the app asks whether to link the two. You need a link to move threads between them. Each computer's page shows its connection, {place:fleet.worksWith}, and its devices.

Linking is two-way, with a permission for each direction: "<A>'s agents can start work on <B>" is Allowed, Ask first or Off, with the most access those threads get ("Up to Auto"). Each direction is stored on the computer the work would run on, so the Mac's setting decides what the PC's agents may do on the Mac, and the other way round. Unlink from the same group.

With a link allowed, an agent can start a thread on the other computer in that computer's copy of the project, read it and message it, and its reply comes back. A computer you only open from this app (Settings › Connections › Computers you use from here) is not a link: you see its threads here, but agents can't work across. This app's sign-in to it renews whenever they connect and ends after 90 days without one, or when that computer removes it. Fleet's All computers page and its own page then say the sign-in ended and offer to connect again with a new code; its threads stay on it.

To carry on a thread on a linked computer, for example before shutting this one down, click its title at the top of the chat or right-click it in the sidebar (or use the command palette), and pick Move to another computer. The thread goes with its messages and its code changes, including files not yet committed; staged changes arrive unstaged. It lands in a new worktree of that computer's copy of the project; the dialog offers to set the project up there when it's missing. When that computer's permission for this one is Ask first, its user allows the move there. The copy left here stays, read-only, with a link to the new one. With Claude, Codex or Pi, and the same kind of agent picked on the other computer, the agent keeps its full memory: its own session moves too (up to 50 MB) and picks up where it was. Otherwise, or if that session can't be resumed there, the agent gets a summary of the conversation; the dialog and the moved thread's timeline say which. Turns from before the move can't be undone there. A working thread can move too: Move when it's done starts the move once its turn and background work finish, and Stop and move now stops its agent first. While it waits, a notice above the message box says what for, with Cancel, and the thread takes no new messages. An agent can move its own thread with thread_move; it goes when that turn ends. To clear a computer before shutting it down, Move threads (on a computer's page in Fleet, or in the command palette) moves several at once, and quitting the desktop app while threads work offers to move them first, quitting once each has gone. When the other computer asks first, it takes each move's files right away and holds them until its user allows them (all the moves from one computer together, or one at a time), so this computer counts them as sent and can shut down; a move that isn't allowed unfreezes here the next time the two connect. What a thread had going comes along when the other computer runs a current Threadlines, and runs there by itself: a goal that was working carries on, the agent is told its check-backs and sets them again, your queued messages are sent in order, its pull requests come along with auto-fix and auto-merge off (a notice there says what was on, with Turn on), and its plans come along, the waiting one with Implement. Until you send the moved thread a message there, its agent can't use other threads, rooms or schedules, and the thread can move only back to the computer it came from. If the link it came over can't confirm which computer sent it, it can't move at all until then. A General Chats thread moves with every file in its folder, up to 100 MB. The dialog says what comes along and what won't work there; the "Moved here" line on the other computer says what arrived and what didn't. If a move doesn't happen, the thread gets back here what the move stopped: its goal and its check-backs, and its queued messages go. A room moves with its agents: the dialog has a row per agent with the matching agent on the other computer picked (same kind and model, else that kind's default), or Leave out. An agent with no match, or left out, arrives as having left, and both ends say which; each agent that comes keeps its own memory or gets the whole conversation once. Move when it's done waits for the agents' hand-offs and replies to finish, and Stop and move now ends them as Stop does. A thread that started other threads moves with them: the dialog lists its threads here, ticked, and one you untick stays here as its own thread, as does one that can't move (the dialog says why). On the other computer the threads that came are still its threads, and its "Moved here" line names the ones that stayed. Threads its agent started on another computer stay there, and the moved thread can't reach them. Moved to the computer one of them is on, when that computer runs a current Threadlines, that thread is its thread again there, nested under it, and its "Moved here" line says so; one that started threads of its own, is archived or moving, or has more access than the moved thread gets there stays separate, and the line says why. The thread taken back has no other threads, rooms or schedules, and can move only back to the computer that started it, until you send it a message there; a message in its parent doesn't count. Move when it's done waits for the threads it started to report back, and Stop and move now ends that wait as Stop does. A thread another thread started can move on its own (Move just this thread) or with its whole family. With its whole family, each thread moves with the agent the other computer suggests for it. On its own it stays that thread's thread on the other computer, which can still send to it, read it and stop it; there, like any thread another computer's agent started, its agent never gets other threads, rooms or schedules. A thread another computer's agent started can move only back to that computer, where it is that thread's thread again. A thread with a message queued by a scheduled task, an assistant or a thread outside its family can't move yet; the dialog says what to finish first.`,
  },
  {
    id: "storage",
    title: "Storage (disk space)",
    keywords: [
      "storage",
      "disk space",
      "disk full",
      "free space",
      "low disk space",
      "low on space",
      "clean up",
      "cache",
      "build files",
      "node_modules",
      "docker",
      "recycle bin",
      "simulator",
      "emulator",
    ],
    body: `Fleet's Computers list shows each computer's free space, when this app connects to it and its Threadlines is recent enough. {place:fleet.storage} on a computer's page shows how full its disk is and how much is safe to clear. Review opens the Storage page.

When a drive that Threadlines or its agents use drops under 25 GB free (or 5% on a smaller drive), open apps connected to that computer show a notice. They warn again under 5 GB (or 1%). Review opens that computer's Storage page. Closing the notice or opening the Storage page clears it on every device. Phones with {place:general.alertNeedsYou} on get an alert. Each drive warns once per level until there is room again. While a drive is low, its free space stays amber in Fleet and on the Storage page.

The Storage page shows what fills the disk: worktrees, Docker, emulators and virtual machines, package caches, the Recycle Bin on Windows, agents and Threadlines, and apps and your files. The lines for worktrees that stay open to the biggest ones, and show when each was last used and why it stays. Opening the page scans when the last scan is over a day old, except on battery. Scan again scans at any time, and Stop ends a scan. A scan reads sizes and deletes nothing.

"Safe to clear" lists what tools download or build again, such as package caches and the packages and build files of idle worktrees. Each row has a checkbox, and one button clears the ticked ones. "Check first" rows are cleared one at a time. Each says what is lost, and opens to its button and, when there is one, a list to pick from. A stopped Docker shows Start on the row itself. Depending on the computer, that covers packages and build files in worktrees used in the last 7 days, idle worktrees, Docker images and build cache, the Recycle Bin on Windows, emulators, simulators, test browsers and Rust build files in projects. Anything in use is skipped, and its row says why.

It never offers to delete games, apps, documents, photos, messages, other accounts' files, agent chat history or Docker volumes. Uncommitted work and branches stay.

On Windows, when the worktree drive is nearly full and another one has much more room, the page offers to put new worktrees there. {place:sourceControl.rebuildDependencies} clears the packages and build files of idle worktrees by itself, while an automatic worktree cleanup is on ({place:sourceControl.worktreeStorage} or {place:sourceControl.autoCleanupWorktrees}). With it on, {place:sourceControl.buildFilesLimit} keeps packages and build files in all worktrees together under a set size, even with those cleanups off. Over it, the worktrees used longest ago lose theirs first. Any used in the last 24 hours, in use or with uncommitted work keep theirs, and a computer on battery waits.

While a computer is offline, the page shows its last scan, with nothing to press. Clearing is for the user: agents have no tool for it.`,
  },
  {
    id: "devices",
    title: "Phones and other devices",
    keywords: [
      "phone",
      "tablet",
      "pair",
      "qr",
      "remote access",
      "tailscale",
      "network",
      "browser",
      "open in the app",
      "alerts",
      "notifications",
      "mute",
      "sound",
    ],
    body: `{place:settings.connections} is where other devices use this computer. {place:connections.devices} lists every phone, tablet, browser and linked computer paired with it; Connect a phone, tablet, or computer there to pair a new one.

{place:connections.computersFromHere} are other computers this app opens, so their threads show here too. {place:connections.options} sets how devices reach this computer: the same network, Tailscale, or a one-time link. A phone away from home connects through Threadlines' relay, end to end encrypted.

A thread link from an assistant or a phone alert, opened in a computer's browser that isn't paired, offers Open in the Threadlines app: it opens the thread in the desktop app on that computer, no pairing needed. On Linux only the .deb install opens these links; with the AppImage, pair the browser instead.

{place:general.alertSound} plays a short sound in the open app, on any device, when an agent finishes or needs you; a thread you're looking at stays quiet. {place:general.alerts} on a phone turns its alerts on and picks which ones it gets. {place:general.alertsQuietAtComputer} holds them while you're using Threadlines on a computer that's connected to the thread's computer: a request that still needs you comes through once you've stepped away, and finished or failed alerts from that time don't. To stop one project's alerts on every phone, choose Mute phone alerts from that project's menu in the project list at the top of the sidebar.

{place:connections.thisComputer} is this computer's name as the others see it.`,
  },
  {
    id: "scheduled-tasks",
    title: "Scheduled and event tasks",
    keywords: [
      "schedule",
      "schedule_delete",
      "cron",
      "recurring",
      "every day",
      "webhook",
      "event",
      "github event",
      "check-back",
      "check back",
    ],
    body: `{place:scheduled} lists tasks that start an agent at set times (once, hourly, daily, weekdays, weekly or a cron rule) or when an event arrives at the task's address (a webhook, or GitHub events like a new issue or failed checks). Each run starts a new thread with the task's instructions, or sends them to one thread as a follow-up.

New task opens an editor laid out like the new-thread screen: "New task in [project]" on top, then a box with the task's name, a schedule button ("Weekdays at 9:00 AM"), the instructions, the model and access buttons, and Create task (Save when editing). The schedule button opens the repeat pattern, the day and time and the next runs; the time zone, a custom cron rule and When something happens sit at the bottom of that panel. A line under the box says where each run goes, with a menu in each part: a new thread or one to continue (and which agent in a room), the local checkout or a new worktree, and the computer. An event task's settings show below that line. Run now, Pause, Resume and Delete are on the task's own page, and each row in the list has a switch to pause or resume it.

Tasks run while Threadlines is running on that computer. A time missed while it was off or asleep gets one catch-up run when it's back, if the missed time was within the last 7 days. A Mac that wakes only briefly for upkeep (screen off) starts nothing; runs wait until it's fully awake. The desktop app can keep the computer awake for them.

Agents can list, create and change scheduled tasks when {place:threads.agentThreads} isn't Off; with Ask me first, a card asks you before a change takes effect. A task an agent sets up on a model already in the room runs at the reasoning you set for that agent, unless the agent or you name another level.

To delete one time-based task from chat, ask directly in a thread you started in its project on the same computer. Pause the task before sending your request. Threadlines checks when that computer first received the message, even if it waited in a queue. If you pause or edit the task later, ask again in a new turn. No run can be starting, queued or in progress. If several tasks match, the agent should ask which one first. Use {place:scheduled} for manual tasks, event hooks or saved event history, or if the chat uses a shared tool connection.

Only one task can be proposed for deletion per turn. To change your choice, wait for the agent to finish and send a new message. A new deletion card cancels the previous unanswered deletion card in this chat, even for a different task.

Even on Automatic, Delete task on the card opens a dialog showing the task's name, short ID and number of run records. Cancel returns you to the card. Delete permanently removes the task, its settings, instructions and run history. Threads and project files stay. To decline the request, choose Not now on the card. If the card expires, the task changes or another run starts, ask again for a new card.

Below the tasks, Check-backs lists the threads an agent set itself to come back to, soonest first, with when and why. A row opens its thread, and Cancel ends the check-back (it stops that agent's session; one saved to the project has no Cancel). Stop in the thread ends every check-back its agents set, by stopping each such agent's session, so work it left running in the background stops too. One saved to the project goes quiet but stays listed, and comes back the next time that agent runs; ask the agent to delete it to end it for good. A thread with a check-back can still wrap up: in Wrapped its row shows a clock with the time left, and it comes back to the list when the agent does.`,
  },
  {
    id: "outside-agents",
    title: "Outside agents and the threadlines command",
    keywords: [
      "cli",
      "terminal",
      "claude code",
      "codex cli",
      "threadlines connect",
      "PATH",
      "command",
    ],
    body: `An agent running in a terminal (Claude Code, Codex and others) can use Threadlines through the threadlines command: list projects, start threads, read them, message and stop them.

What it can do is up to you: See threads, Start threads (and message or stop the ones it started), or Work with all threads, which also lets it message, stop and answer questions in any thread in its projects. Only you grant Work, and no outside agent answers approvals. Once its work runs in a thread, that thread's agent gets read-only Threadlines tools and no browser panel until it starts fresh (your next message there, or Start fresh on the thread's notice).

A message it sends while a thread is working waits above the message box as "Queued from" its name and goes as the next turn, one per thread at a time. You can remove it there; Stop, or a turn that ends in an error, takes it back. It can read a long message in full, not just its first 4,000 characters.

{place:connections.threadlinesCommand} (desktop app) puts the command on your PATH. Then, in a new terminal, \`threadlines connect\` signs the agent in: the browser shows a short code, and you approve the agent in the Threadlines window when the same code shows there, choosing what it can do and its highest access. After that: \`threadlines projects\`, \`threadlines thread start <project> "<prompt>" --wait\`, and \`threadlines thread list\`, \`read\`, \`send\`, \`wait\`, \`stop\`.

{place:connections.agentsUsingThis} lists each agent you let in, to change its access or remove it. {place:connections.agents} also shows the address agents use.

It can work on your other computers linked to this one in Fleet too, through this one: in its Change dialog, Other computers asks each one, and you allow it on that computer. It never gets more there than here, and this computer has to be on. \`threadlines computers\` lists them; \`--computer <name>\` sends a command there.`,
  },
  {
    id: "assistants",
    title: "Assistants: Claude, Grok Bot, dots and Muse",
    keywords: [
      "assistant",
      "always-on",
      "claude",
      "grok bot",
      "dots",
      "muse",
      "claude duet",
      "custom connector",
      "connector",
      "key",
      "inbox",
      "webhook",
      "alert",
      "grok routine",
    ],
    body: `Always-on assistants run in their makers' cloud. Through the relay they can see projects and threads, start threads, and message or stop the ones they started. With Work with all threads, which only you grant, they can also message, stop and answer questions in any thread in their projects. Checking in, they see what needs you (approvals, questions and plans), what finished or failed since they last looked, and what a thread changed, with its pull request's checks and review. This computer keeps that record of finished and failed for 7 days, only while an assistant is connected or an alert address is on.

To connect one, add Threadlines from Claude's connector directory, or paste {place:connections.assistantAddress} into another assistant as a custom connector. Its sign-in page asks for a code: choose {place:connections.addAssistant}'s Connect an assistant, type the code it shows into that page, then allow the assistant in the window that opens, choosing what it can do and its highest access. Only type the code into a page your own assistant just opened. An assistant that takes a key instead of signing in (Muse) gets one from Create a key, shown once with the address. For Muse, ask it in a chat to add a custom connector with that address, then enter the key in the box Muse opens for it, never in the chat, and choose Always allow when Muse asks to reach threadlines.dev: Muse holds each request until it's allowed and gives up after about 45 seconds.

{place:connections.assistantsUsingThis} lists each assistant you let in, to change its access or remove it. Each shows by what it is, with its mark: Grok Bot signs in as Cursor, so Threadlines guesses from how an assistant signs in, and you pick another in the approval dialog or with Change. A thread an assistant starts shows its mark before the title in the sidebar, and its name beside the title at the top of the thread. Assistants never answer approvals or plans; those wait for you. A message an assistant sends while a thread is working waits above the message box as "Queued from" its name and goes as the next turn; you can remove it, and Stop takes it back. Once an assistant's work runs in a thread, that thread's agent gets read-only Threadlines tools and no browser panel until it starts fresh (your next message there, or Start fresh on the thread's notice).

With {place:connections.assistantAlerts}, this computer wakes an assistant instead of waiting for it to check in: it sends a signed alert to a web address when a thread needs you, finishes or fails. An alert carries only the kind, the project, the computer and a link, never a thread's title or what its agents wrote. For a Grok routine, add its webhook URL with its key (\`Bearer crsr_…\`) as the Authorization header, so the routine runs and checks in to see what happened. Skip threads I'm looking at, on by default, holds back alerts for threads you have open, since the routine runs a model for each one. Finished only when I ask sends a finished alert just for turns where the user told the thread's agent to tell their assistant ("let Grok know when you're done"); the agent's alert_assistants tool marks that turn, and it goes out when the turn ends, even while the thread is open. Agents in threads another computer, an outside agent or an assistant started can't mark a turn, nor can community agents that don't take Threadlines' tools.

Dots and ChatGPT Work chats can subscribe to those alerts themselves (MCP Events), for one kind of alert and every project they can see or just one. A subscription shows in that same list with the assistant that added it and when it must be renewed by. The assistant renews it on its own, at most a week at a time. Its only action is Remove, and the assistant can subscribe again while it's connected; remove the assistant to stop it for good. None of these alerts cover General Chats.

An assistant connected here can work on your other computers linked to this one in Fleet: in its Change dialog, Other computers asks each one, and you allow it on that computer, never with more than it has here. Its calls go through this computer, so this one has to be on. Alerts are set on each computer.

While this computer is asleep or Threadlines is closed, assistants are told it's offline. The relay passes their requests to this computer and can read them, unlike a phone's, which are end-to-end encrypted.`,
  },
  {
    id: "providers",
    title: "Providers, sign-in and models",
    keywords: [
      "provider",
      "sign in",
      "login",
      "account",
      "model",
      "api key",
      "claude",
      "codex",
      "grok build",
      "cursor",
      "usage limit",
      "rate limit",
      "continue at reset",
      "workspace",
      "team",
      "chatgpt",
      "gateway",
      "model provider",
      "security notice",
    ],
    body: `{place:settings.providers} lists the agents this computer can run (Claude, Codex, Grok Build, OpenCode, Pi and others), in use and not in use. Each card has its account and sign-in, its models, how it appears (name and color), and how it launches (command and environment variables).

{place:providers.community} adds agents from the open ACP registry; Threadlines hasn't tested those.

Claude's models come from Claude Code itself, so a new one shows up without a Threadlines update. A model Threadlines has no settings of its own for starts on Default reasoning: no level is sent and Claude Code picks one. When Claude Code stops listing a model, the picker stops offering it, but a thread, room agent or setting already on it keeps it.

Antigravity runs Google's Antigravity CLI (agy), which Threadlines downloads and checks itself; it needs 1.5.24 or newer, for a custom path too. New models arrive with a newer Antigravity: when Google publishes one, the Antigravity card offers Update, and the picker lists the new models after it, with the reasoning level as its own choice. An Antigravity installed before the move to the CLI shows Update, and a Google sign-in from then needs one more sign-in. Signing in with Google opens Google's page on the device you started from; paste the code the Antigravity page shows into the box Threadlines shows. Sign out removes only that account's sign-in; your own agy in a terminal stays signed in. While Antigravity waits on a command, a timer or a subagent it started, its turn stays working with Stop, and its reply when that work ends lands in the same turn; Stop ends the turn and that work. A message sent while it answers waits for the turn to end; one sent while it only waits on that work ends the turn and goes at once. Each subagent or /swarm worker Antigravity launches shows like other agents' subagents, with its role or handle, model, prompt, report (or swarm board [done] post), and recent steps; swarm board calls show readable titles, parked swarm workers reopen if woken in a later round and keep the idle reaper from stopping the session early, and deleting or reverting the thread cleans up worker files too. When a thread has a /swarm, the Agents panel adds a Swarm view with Overview, Roster (including per-member transcripts), and a filterable Board feed that stays readable after restarts. Images and audio go to Antigravity inline, PDFs and text files as documents, other files as a path. Its turns count on {place:usage}.

Each Antigravity account brings in your own rules and skills from ~/.gemini at every start (AGENTS.md, GEMINI.md, config/rules, and the config/skills and antigravity-cli/skills folders with skills.json); on Antigravity 1.5.16 and newer, user-global ~/.agents/skills is also discovered automatically. Your sign-in, hooks, plugins and MCP servers stay out of ~/.gemini and are managed per Antigravity profile inside {place:settings.plugins}. Antigravity runs a skill or one of its own commands (such as /goal or /compact, when it offers them) when a message starts with / and its name, so typing / in the composer lists its skills, and while Antigravity runs in that thread, the commands it offers there. A message whose typed words start with one of those goes to Antigravity alone and as typed, even in plan mode; the context Threadlines would put in front of it waits for the next ordinary message. Editing an earlier message stops anything Antigravity still runs before the files are restored, cleans up the retired conversation files, and starts it over with only the turns before it, since it can't rewind its own conversation.

How much of each plan you've used is on {place:usage}. The ring beside the composer's send button shows the same limits when you hover or tap it; a short upright hairline on each bar whose window length is known (5-hour, weekly, and longer) marks how much of that window has passed (hover the mark for the exact share, "55% of the week has passed"), so a bar filled past its mark is on track to run out before the reset, and weekly (and longer) windows say "ahead of pace" once they are clearly past. The same marks show on a provider's Usage tab in Settings › Providers. Clicking a limit there opens {place:usage}. An Antigravity account signed in with Google shows a 5-hour and a weekly limit for each group of models Google meters apart (Gemini, each Gemini 4 model with its own limit, and Claude & GPT together), read from Google every few minutes; each model in the picker shows its own group's limit. When Google returns banked quota resets for an Antigravity account, Settings, the Usage tab, the composer ring, and matching limit notices let you inspect or claim them. Google renews that sign-in only while Antigravity runs, so when it has lapsed the last numbers stay, with their age and a line saying a chat refreshes them. API-key and Vertex AI accounts have no plan limits to show.

An agent's row that says Can't start means its program is on this computer but fails to launch, usually because an update stopped partway. It is not a sign-in problem: the sign-in is still saved. The row has Reinstall when Threadlines can put that same copy back: with npm, bun or Homebrew for a copy they installed, or with the agent's own installer for a copy sitting where that installer puts it (Claude, OpenCode, fx, Muse Code, and Codex on Windows). For Pi it reinstalls an npm copy, or installs Threadlines' own copy of Pi. There is no Reinstall for a copy from pnpm, Scoop, winget or Nix, or for one at a custom path; reinstall those the way they were installed. An update that leaves an agent unable to start runs that reinstall once on its own before reporting. Community agents are installed by Threadlines itself and have Install again instead. Antigravity and Grok Build are downloaded and checked by Threadlines, so they aren't covered.

A Claude sign-in made with Claude's own sign-in (not an API key or a long-lived token) ends on a date that renewing doesn't move: up to 3 days before the date Claude saved. From 10 days before, the Claude row in Settings and the notice above the message box say when, with Sign in again; signing in again sets a new date. The notice's X hides it until the next sign-in.

When a Codex ChatGPT sign-in belongs to more than one workspace (a personal one and a company's, say), the Codex row shows the one in use, and its Account & Sign-in has Workspace: pick another and Switch. Switching first stops that Codex's running chats and holds new ones until it's done. A workspace behind company sign-on opens a sign-in page; Cancel keeps the current workspace. A chat whose data the old workspace keeps in another region may not continue after a switch; start a new thread for it. It needs Codex 0.167 or later.

Grok Build runs on the managed @cursor/sdk runtime that Threadlines downloads on demand, with browser sign-in or an API key, isolated extra accounts, and an optional Team ID in Configuration for team workspaces. Grok CLI has been retired; older Grok threads stay read-only and let you continue in Grok Build, pick another agent, or start a new thread with a recap.

When Codex's own config points it at a gateway or another model provider instead of OpenAI, the Codex row says Runs on and the provider's name, and Account & Sign-in has a Model provider line. Threadlines only shows it; change it in Codex's config. A ChatGPT sign-in beside it keeps its email, workspace and Sign out. The model Codex's config names is in the model picker and is the default for new threads, and titles and commit messages written by Codex go through the gateway too. A Codex agent answering on the side in a room still runs on OpenAI. It needs Codex 0.168 or later.

When OpenAI asks a ChatGPT account to do something about its security, the Codex row says Security notice, and Account & Sign-in shows OpenAI's words with a button that opens the page on OpenAI's site. It needs Codex 0.169 or later.

When Claude Code refuses to start (a settings file that is not valid JSON, a bad proxy address, a version too old), the chat shows Claude Code's own reason once, with the file and its backup for a broken settings file. Fix what it names, then Retry.

If Codex's sign-in goes stale in a chat before it has started on your message, Threadlines restarts Codex and sends the message again, once, with a note in the chat. If that fails too, the chat asks you to sign in.

When a Claude, Codex or Antigravity usage limit stops a thread, the notice above the composer says which limit and when it resets. Its Continue at reset switch sends "Continue where you left off." a minute after the reset, from the computer the thread runs on (a Mac that wakes only briefly for upkeep waits until it's fully awake), or within a few minutes of the limit resetting early because the user spent a limit reset, and {place:threads.continueAfterUsageLimits} turns it on for every limit. With it on, a thread another thread's agent started on this computer also waits for the reset instead of failing, and its answer goes back once it continues; so does a thread hearing back from one it started. Stop ends the wait, and a turn you stopped never comes back by itself. If you added another account of the same agent that still has room, the notice offers it by name. By default you choose an account. With {place:threads.usageSwitchAccounts}, only the accounts you include can switch automatically, on the same model and shared conversation history. The nearest eligible weekly reset comes first. A limit with a known reset can trigger a continuation on another eligible account, even when Continue at reset is off. If background work is still running, the switch waits until it ends. The notice says so and offers Cancel automatic switch, which leaves that work running and Continue at reset as it was. Switching by hand afterwards ends the work. A cap lifts in its own final five hours unless you change the interval. Hard limits still apply. An external reserve hook can still stop the turn. With {place:threads.usageSwitchBackups}, a thread whose account and any it can switch to are out goes on with the first model on the user's list that has room, on a new agent that starts from a recap. That recap goes to the backup's provider, which may be a different company. It has the thread's recent messages word for word, a short log of the agent's steps with some command output, and up to eight attached files. Only a thread on an account in either list moves, and it stays on the new provider. Rooms, goals and scheduled runs don't move. If messages are waiting when a limit stops a turn, the thread stays put too.`,
  },
  {
    id: "plugins-skills-instructions",
    title: "Plugins, skills and agent instructions",
    keywords: [
      "plugin",
      "skill",
      "mcp",
      "hooks",
      "AGENTS.md",
      "CLAUDE.md",
      "instructions",
      "rules",
    ],
    body: `{place:settings.plugins} manages what agents can use beyond their own tools, per provider, on this computer or one project: {place:plugins.installed}, {place:plugins.apps}, {place:plugins.connections} (MCP servers) and {place:plugins.hooks}. Codex, Claude and Antigravity manage installed plugins and browse their catalogs (Antigravity installs official, partner, GitHub and local plugins per profile). When a project is selected in the scope picker, toggling plugins or personal skills for Claude or Antigravity (or user-managed MCP servers for Antigravity) saves a per-project override (in .claude/settings.local.json for Claude, or beside the Threadlines profile for Antigravity, shared across linked worktrees) without changing the machine-wide default; open an item to reset it back to the machine default. For Antigravity, the page also shows an estimated token meter against Antigravity's 20,000-token customization budget and warns before tools are dropped. In {place:plugins.connections}, Antigravity also lets you add, edit, toggle, remove and sign in to MCP servers per profile (Streamable HTTP with custom headers or Google ADC, local stdio, or remote OAuth via mcp-remote), open a user-managed server to disable individual tools or mark tools eager vs on demand, or opt a connection into Load before first turn (preloading it synchronously over ACP session setup so it is ready on Turn 1 at the cost of charging all of its tools eagerly to the 20k budget). Grok Build and local OpenCode show their configured MCP servers read-only. Adding, editing, toggling, removing or signing in to an MCP connection applies on the next turn without restarting the app: waiting pre-warmed sessions retire, Codex reloads MCP servers in-session, and idle ACP sessions restart and resume their conversation. Its Skills tab ({place:plugins.skills}) lists skills across every enabled provider (Codex, Claude, Antigravity, Grok Build, OpenCode, Pi, Muse, fx and community agents), lets you toggle skills for Codex, Claude personal skills, local OpenCode and Antigravity personal skills (inside Threadlines profiles), and lets you inspect, reveal in folder, open provider config, create or delete skills where supported.

{place:settings.instructions} shows the instruction files each provider reads in a project (like AGENTS.md or CLAUDE.md), to open or edit.`,
  },
  {
    id: "project-brief",
    title: "Project brief and notes",
    keywords: [
      "brief",
      "project brief",
      "project instructions",
      "standing instructions",
      "rules for every thread",
      "project memory",
      "project notes",
      "notes",
      "suggested note",
      "keep note",
    ],
    body: `A project's brief is text the user writes once. Every thread in the project gets it as the user's standing instructions, on any agent. It is set in {place:instructions.brief}: pick the project at the top, write it, Save. Up to 8,000 characters. Agents can't change it.

New threads get a change at once. A thread that is already open gets it the next time its agent starts: after the app restarts, after a model switch, or after a stop. Threads behind the link fence, or started by an outside agent, don't get it.

Threadlines keeps it on each computer, not in the repository. Save stores it on every connected computer that has the project, and the line under the box says where it went. If the computers hold different briefs, the page shows the picked computer's and offers to copy it to the others. If another device saved first, Save says so and shows the newer text instead of overwriting it. Set up on another computer copies the brief with the project.

Project notes are short notes for later threads in the project: a title, one line and a text. Every thread gets the list when its agent starts, titles only once the list is long, and can read a note's text. A project keeps up to 150 notes. Notes are what other agents or the user left, not the user's instructions. They stay on the computer whose agents wrote them and are listed in {place:instructions.notes}, where the user can add, edit or remove one.

{place:instructions.notesMode} decides what an agent's note becomes, for every project on that computer. Ask me first, the default: it is a suggestion, shown in the notes list and as a row in the thread that wrote it, with Keep and Discard. No agent sees a suggestion until the user keeps it, and it never marks the thread as needing the user or holds anything up. Keep without asking: it is kept at once, but only threads running with no more access than the agent that wrote it see it, until the user presses Show to all threads. Off: agents don't write notes, and kept notes still reach threads. Only the user can keep a note or change this setting.

The project menu's Project brief and notes, the command palette and the lead chat's crown card (Brief and notes) open the page too.`,
  },
  {
    id: "browser-panel",
    title: "The browser panel",
    keywords: [
      "browser",
      "preview",
      "localhost",
      "web page",
      "screenshot",
      "sites",
      "page size",
      "viewport",
      "sign in",
      "cookies",
      "passwords",
    ],
    body: `In the desktop app a browser panel sits beside the chat. Agents use it to open your dev server, check a layout, reproduce a bug or fill in a form, and you watch every step; you can also mark up the page and send the marks to the agent.

{place:general.sitesAgentsCanVisit} decides which sites agents may open without asking you first. Local addresses always work.

{place:general.browserSignIns} is Shared by default: every project on a computer uses one browser, so you sign in to a site once and every project's agents can use that sign-in. Local sites are shared too, so two projects on localhost:3000 see each other's cookies and storage. Per project gives each project its own. Each project still has its own allowed sites. The browser can't use Chrome's saved passwords or your Chrome sign-ins.

Show device toolbar, in the browser's options menu (⋮), sets the page's size: Responsive fills the panel, and a Phone, Tablet, Laptop or Desktop size shrinks to fit it. New tabs open at {place:general.browserPageSize}, which the size menu can also set.

Words typed in the browser's address bar are searched for, with the search engine set in {place:general.browserSearchEngine}. An address loads as it always did.`,
  },
  {
    id: "search-and-commands",
    title: "Search and commands",
    keywords: ["search", "command palette", "cmd k", "commands", "find", "filter", "quick open"],
    body: `Search (Cmd+K, Ctrl+K on Windows and Linux, or the Search field at the top of the sidebar) finds threads by title and by what was said in them, every command the app has, settings, and projects, in one list with the best match first. With nothing typed it shows the threads last opened on this device and a few commands you use most.

The filters under the field (All, Threads, Commands, Settings, Projects) narrow it to one kind; while you type each shows how many it holds. Tab and Shift+Tab move between them, and typing > first switches to Commands. In All each kind shows five rows, then Show all for the rest. Escape clears the text, then the filter, then closes.

A setting opens its page with the row lit. A typed folder path offers Add project there, and New project creates a fresh folder (with optional Git initialization) under {place:general.addProjectStartsIn} or where your existing projects live. Search includes archived threads by title, branch and message text. Open a result to read it without restoring its worktree. Choose Unarchive to continue the conversation.`,
  },
  {
    id: "terminals",
    title: "Terminals",
    keywords: ["terminal", "shell", "split", "dev server", "tabs", "command line", "console"],
    body: `Each thread has a terminal drawer under the chat (Cmd+J, Ctrl+J on Windows and Linux): its tabs start in the thread's folder and belong to that thread. In the sidebar, a terminal icon on the thread's row pulses while a command runs in one of them. The icon stays still when an agent in the thread left a command running, like a dev server; hovering the row names it.

{place:terminals} (the rail button, or Cmd+Shift+J) holds terminals tied to no chat, for running a web server and an API side by side. "New tabs in" at the top picks the project the next tab or split starts in; each tab names its folder, and picking another project leaves open tabs where they are. Nothing there starts an agent or a chat.

Every computer has its own set: the menu groups projects under each computer's name, and picking one on another computer shows that computer's tabs. Shells run on that computer and keep running while you look at threads; quitting or restarting Threadlines there stops them, and a command that was running is offered again. Killing a tab stops its shell and drops its output. A computer that's offline shows its tabs again once it's back.`,
  },
  {
    id: "device-tab",
    title: "The Device tab",
    keywords: [
      "device",
      "simulator",
      "emulator",
      "ios",
      "android",
      "iphone",
      "xcode",
      "android sdk",
      "app preview",
      "device_open",
      "agent-device",
      "iphone duo",
      "foldable",
      "accessibility frames",
      "record",
      "recording",
      "float",
      "floating",
      "chips",
      "event log",
    ],
    body: `The Device tab in the right panel shows a live iOS Simulator or Android Emulator running on the thread's computer. You tap, swipe and type on its screen as on a phone (touch screens also get a Keyboard button). The screen sits in a drawing of the device's model (an unknown model gets a plain frame). You can open several devices at once in a thread: each open device is a chip across the top (rename from its menu or by double-clicking, + opens the picker), and only the visible one streams. The Float button moves a device into a small draggable, resizable window over the chat while the right panel shows something else; Open in right panel brings it back (floating is hidden in the phone layout).

The toolbar above the screen has Home, the app switcher, Back and Recents on Android, rotate, save screenshot, record a flow, float, accessibility frames, Tools, and a More menu with Close device and Power off. Record a flow captures taps, buttons, Tools actions, key screenshots and a video of the screen (up to 3 minutes or 10 MB) and appends them to the thread's unsent draft; any file the draft cannot save stays available to download in the Device tab. Accessibility frames outline each element on screen and show its label on hover; their Inspect button makes a tap show the label instead of touching the device. An iPhone Duo shows its stance buttons beside the screen (closed, book, open, laptop, tent, and table mode where offered), and an Android foldable shows fold and unfold. The Tools drawer sets appearance, text size, accessibility options, location and permissions, opens a URL, launches or quits an app, shakes an iOS simulator, sends a test push and streams the event log on iOS, and sets the network on Android.

Open it from the right panel's + menu or its launcher, or with Open device in the command palette. It shows in project threads, not General Chats.

iOS needs a Mac with Xcode, and Android needs the Android SDK with the emulator. Opening the tab downloads nothing: {place:devices.enable} has to be on first, and then the device hub installs the first time the tab or an agent asks. {place:devices.tools} shows the installed versions and an Update button when a newer one is needed.

Agents get device tools only in project threads (not General Chats) while {place:devices.agentAccess} is on, and only in sessions started after it was turned on. When an agent starts booting, opens, or drives a device, Threadlines brings up the Device tab for anyone watching the thread (or when you switch back to it) and marks the tab live while the agent works, unless that device is already floating over the chat or the window is narrow. Closing the Device tab or a device chip hides it without powering off right away; Power off is in each chip's menu, the toolbar's More menu, and the device list. Virtual simulators and emulators that Threadlines booted shut down automatically after 15 minutes with no viewer open and no active turn on a claiming thread, when Threadlines quits, or when {place:devices.enable} turns off. Simulators you started outside Threadlines stay running.`,
  },
  {
    id: "file-viewer",
    title: "The file viewer",
    keywords: [
      "file",
      "files",
      "viewer",
      "editor",
      "edit a file",
      "open a file",
      "pdf",
      "svg",
      "outside the project",
      "restore original",
      "reveal in finder",
    ],
    body: `The file viewer opens over the chat: from the folder button in the chat header (Browse project files), or by clicking a file name in the chat. Its file list holds the project's files and a Go to file search; files from outside the project are listed apart, under Outside this project.

A file the agent named without its full folder (\`Model/Form.php\`) opens the one project file that ends that way. In a worktree thread, the project folder is searched too when the worktree lacks the file. If several files match, nothing opens: ask the agent for the full path.

Click a line number to select lines (drag for a range) and add them to the chat, or attach the whole file. The open button in its header opens the file in one of your editors, or reveals it in Finder or Explorer.

Edit (or double-click, or start typing) edits the file in place, and it saves as you type. If the file changed on disk meanwhile, for example an agent edited it, the footer offers Reload file or Keep my version. Editing is off for files over 1 MB, read-only files, text that isn't UTF-8, and on touch screens.

A file outside the project opens and edits the same way, but git doesn't track it, so Threadlines keeps the original before the first save, for 30 days. Restore original in the footer puts it back.

Pictures and PDFs show in the viewer, PDFs with zoom and find. An SVG shows as a picture, with Show source for its code. Videos and sound files play in it: one up to 64 MB loads as it opens, a bigger one waits for Load, and one over 1 GB doesn't play here. Any other file offers Reveal in Finder (Explorer on Windows) and Copy path. A folder outside the project opens in Finder or Explorer.`,
  },
  {
    id: "media-tab",
    title: "The Media tab",
    keywords: [
      "media",
      "assets",
      "pictures",
      "images",
      "screenshots",
      "videos",
      "audio",
      "documents",
      "generated images",
      "before and after",
      "play video",
      "pdf preview",
      "attachments",
      "shared in chat",
    ],
    body: `The Media tab in the right sidebar lists the pictures, videos, sounds and documents (PDFs, Word, slides and the like) that agents created or changed, then, under Shared in chat, the pictures the chat showed and the pictures and PDFs you attached. Open it from the sidebar's list of panels or its + menu.

It opens on the current thread; All threads shows every thread in the project, each file marked with the thread that made it. Files are grouped by type, and each is marked A (the thread added it) or M (it changed one that was there). Search by name, sort newest, oldest or by name, and group by type or by thread. Pictures and PDFs show as small pictures (a PDF its first page); a video shows its first frame once it has played.

Click a picture to see it full size, with arrows to step through the rest; a changed picture has Before and After. A PDF, video or sound file opens in the file viewer, where videos and sound play. Right-click any file to preview it, open it in the file viewer, go to the turn that made it, open it in your editor, reveal it in Finder or Explorer, or copy its path.

Files agents made are listed only from inside the project's folder. Shared in chat covers the rest: a screenshot a tool took, a picture an agent's reply showed (even from a temp folder or a folder git ignores), and your attachments. Each says where it came from (You attached, From a tool, In a reply), and right-clicking it can go to that message. A picture is listed once, at the newest place it showed, and one the files above already list isn't repeated. A file deleted since doesn't show. Right after an update, pictures from older chats appear over the first minutes while they are looked through.

In the Diff tab, a changed picture shows its Before and After side by side instead of a file name.`,
  },
  {
    id: "source-control",
    title: "The Source tab and Git",
    keywords: [
      "git",
      "source control",
      "source tab",
      "side panel",
      "header",
      "down arrow",
      "uncommitted",
      "commit",
      "push",
      "pull",
      "behind",
      "remote",
      "branch",
      "bookmark",
      "jujutsu",
      "jj",
      "merge",
      "stash",
      "changes",
      "graph",
      "fetch",
    ],
    body: `The panel button at the right of the chat header opens a side panel, and so does Cmd+D, or Ctrl+D on Windows and Linux. Its Source tab is where you work with Git in the thread's checkout. {place:sourceControl.openPanelByDefault} opens it as you enter a thread.

Beside that button the header shows uncommitted lines added and removed, and ↓ with how many commits the branch is behind its remote. Click the counts to open the Source tab. ⌘-click the ↓ count (Ctrl+click on Windows and Linux) to pull without opening the panel, or right-click it, or hold it on a touch screen, for a menu with the same pull. A narrow header hides the counts.

The Source tab lists staged and unstaged changes; click a file for its diff. The main button commits and pushes, writing the message unless you pick Write message from its menu first. With nothing to commit, it only pushes. The same menu has Commit only, Commit without hooks (a one-off --no-verify commit), Push only, Force push with lease (when a non-default branch has diverged from its remote), Stash changes, View stashes and Review changes (which opens a fresh review thread with any ready provider). If a commit hook blocks a commit, or if a non-default branch push is rejected because the remote diverged, the panel offers a one-off confirmation dialog to retry safely. Below it are Pull, New PR or Open PR, and the branch menu for creating, switching and merging branches. New PR opens a preview dialog where you can pick a repository template, edit the title and description, toggle Draft (remembered per repository), and confirm the target branch before pushing or creating the request. Graph shows the history. Right-click a commit to copy it, review it, tag it or open it on the site that hosts the repository.

Pull only fast-forwards, so it never merges or rebases. With uncommitted changes it asks to stash them, pull, and put them back. If the remote branch was force-pushed or recreated, Pull offers to back up your branch before taking the remote's. Pull and the Source tab's buttons wait while another Git action changes the checkout. In a project inside a bigger repository, the Source tab asks before it changes anything.

The ↓ count is only as fresh as the last fetch, and {place:sourceControl.fetchInterval} and {place:sourceControl.fetchPrune} control background fetches and remote branch pruning. Use {place:sourceControl.defaultCommitAction}, {place:sourceControl.defaultBranchPushPolicy}, {place:sourceControl.branchPrefix}, {place:sourceControl.autoNameWorktreeBranches}, {place:sourceControl.worktreeSubmodules}, {place:sourceControl.worktreesDirectory}, {place:sourceControl.autoCleanupWorktrees}, and {place:sourceControl.autoCleanupWorktreesDeleteBranch} to configure commits, branch naming, worktree submodule initialization, where Threadlines creates new worktrees, and opt-in automatic cleanup of safe unused worktrees (and whether cleanup also deletes merged local branches). When a repository has a .worktreeinclude file at its root (using .gitignore pattern syntax), Threadlines automatically copies matching gitignored files such as .env into new thread worktrees when they remain ignored on the target branch (skipped for PR checkout worktrees). Removing a worktree with uncommitted changes or a detached HEAD saves a recovery snapshot under Git refs so you can restore the worktree and its edits later from Clean up worktrees or the missing-folder notice. From the branch menu you can also move or copy uncommitted changes between the local checkout and a worktree. Choose a custom Git binary in {place:sourceControl.gitBinaryPath}, a custom Jujutsu binary in {place:sourceControl.jjBinaryPath}, and default clone or publish protocol in {place:sourceControl.remoteProtocol}. Jujutsu (jj) repositories (pure .jj, secondary jj workspaces, and colocated .jj + .git checkouts when jj is installed) are detected automatically, hide staging and stash controls, display change IDs and bookmarks in the Source tab, and can be pinned to Git or Jujutsu with .threadlines/vcs.json. Configure {place:sourceControl.reviewModel}, {place:sourceControl.pullRequestAutoFixDefault}, {place:sourceControl.pullRequestAutoFixMaxRounds}, and {place:sourceControl.removeAgentCreditsOnMerge} for reviews and pull requests. Commit and pull request text follow {place:sourceControl.writingStyle}, {place:sourceControl.followPrTemplates}, and {place:sourceControl.writerModel}. Manage host sign-ins and credentials in {place:sourceControl.providers} (GitHub and GitHub Enterprise Server via browser or token, GitLab Cloud and self-hosted via token, and Bitbucket Cloud via API or access token, plus per-host sign-out), and {place:pullRequests} lists your pull requests across projects. In a pull request's Code tab, mark files as viewed to collapse them as you review (synced with GitHub, or saved on this computer for GitLab and Bitbucket Cloud; files that change in a later push reopen automatically).

{place:sourceControl.agentGitRules} lets you limit {place:sourceControl.agentGitCommits}, {place:sourceControl.agentGitPush}, {place:sourceControl.agentGitPullRequests}, {place:sourceControl.agentGitForcePush}, and {place:sourceControl.agentGitTrailers} across interactive chats, child threads, /goal runs, and scheduled tasks, covering both Git and Jujutsu (jj) commands. When scopes overlap (for example, a /goal running inside a child thread), any matching block applies. Rules never block your own Source tab buttons, and PR auto-fix runs respect the thread's active rules. Enforcement varies by agent: Claude Code and Pi enforce direct visible commands in tool hooks across all access levels (and Claude Code also disables native attribution settings when blocking AI co-author trailers); Codex, OpenCode, and ACP agents enforce rules only when asking Threadlines for command approval (not when running commands without asking, such as Full access or session grants); every provider receives active rules as turn instructions. Indirect scripts and external body files (such as --body-file) cannot be statically inspected. Individual projects can override repo-specific Source Control settings and Agent Git rules; this guide shows computer defaults, while each thread's hook and turn instructions follow its project's effective rules.`,
  },
  {
    id: "issues",
    title: "Issues",
    keywords: [
      "issue",
      "issues",
      "bug",
      "bugs",
      "work item",
      "jira",
      "jira cloud",
      "azure boards",
      "gitea",
      "forgejo",
      "codeberg",
      "unread dot",
      "ticket",
    ],
    body: `{place:issues}, beside Pull Requests in the left bar, lists issues and work items across your connected GitHub, GitLab, Azure DevOps Boards, Gitea, Forgejo, Codeberg, and Jira Cloud accounts. Bitbucket Cloud retired its native issue tracker in August 2026 and shows as unsupported.

Switch between Maintained (every repository or project you can write to, including ones not cloned locally), Opened by me, and Assigned to me, or toggle Open and Closed. Search runs on the host, and you can filter by host, repository or project, labels, assignee, author, or local workspace repositories only. Clicking a row opens it in the split detail view with tabs across the top, comments, reactions where supported, title and body editing, close or reopen, label and assignee pickers, and New issue. Start thread opens a thread with the issue context, cloning the repository first or letting you pick a local workspace project when the issue has no Git repository (such as Jira Cloud).

A blue dot on the Issues icon marks new open issues or comments on local workspace repositories. Opening Issues clears the dot across your connected devices until newer activity arrives. Connect or remove Jira Cloud sites in {place:sourceControl.issueTrackers} using your *.atlassian.net site, email, and an Atlassian API token (classic or scoped).`,
  },
  {
    id: "ci",
    title: "CI",
    keywords: [
      "ci",
      "github actions",
      "actions",
      "gitlab ci",
      "azure pipelines",
      "bitbucket pipelines",
      "forgejo actions",
      "pipeline",
      "workflow run",
      "run workflow",
      "build",
      "nightly",
      "release",
      "failed run",
      "failure alert",
      "re-run",
      "cancel run",
      "log",
    ],
    body: `{place:ci}, beside Issues in the left bar, shows CI runs from your projects on every connected computer, newest first, with what is running at the top. It covers GitHub Actions, GitLab pipelines, Azure Pipelines, Bitbucket Pipelines, and Actions on Gitea (1.25 or later), Forgejo (15 or later; jobs need 16) and Codeberg, with the same sign-in as pull requests in {place:sourceControl.providers}. A Bitbucket token also needs the scopes read:pipeline:bitbucket and write:pipeline:bitbucket.

Open a run to see its jobs, the step each one is on, and the logs of finished steps. GitLab and Bitbucket list no steps inside a job, so a job there opens on its log. A job's log comes only once that job finishes, so a running job shows its step and timer, not live output. With write access to the repository you can cancel a run, re-run its failed jobs or all of them, and start any workflow that can run manually, with its own inputs and a branch or tag. What a host doesn't let other apps do is left out: GitLab and Azure DevOps can't re-run all jobs, Forgejo and Codeberg can't re-run only the failed ones, Bitbucket can't re-run any, and older Gitea and Forgejo servers do less. A failed run can go to an agent as a draft in a new thread; nothing is sent until you send it.

Threadlines can tell you when a run fails on the default branch or in a release. Each repository has its own switch for this on {place:ci}, on by default only for repositories you administer, and it applies on all your connected computers. You get an alert when a workflow goes from passing to failing, and at most one every 12 hours while it keeps failing: a notice in the app, a system notification when you aren't looking at the window, and an alert on phones that have {place:general.alertFailed} on. A blue dot on the CI icon stays until you've looked at the failure or a later run passes. Pull request and merge queue runs don't alert here.`,
  },
  {
    id: "pages-and-command-requests",
    title: "Agent pages and command requests",
    keywords: ["page", "chart", "diagram", "mockup", "run command", "card", "artifact"],
    body: `With {place:threads.agentPages} on, an agent can show a chart, diagram, mockup or document as a page in its reply. Select text in a page to copy it or add a note on it for your next message, as in the chat's own text. {place:threads.claudeArtifacts} lets Claude also publish one to claude.ai for a link you can share.

With {place:threads.commandRequests} on, an agent can ask you to run a command it can't run itself (one that needs your password or sign-in, or a long-running server): a card in the chat with Run, Put in terminal and Skip, and the output comes back to the agent.`,
  },
  {
    id: "themes",
    title: "Themes",
    keywords: [
      "theme",
      "custom theme",
      "colors",
      "font",
      "background",
      "art",
      "animated",
      "glass",
      "look",
      "showcase",
      "share theme",
      "delete saved theme",
      "vs code theme",
      "vscode",
      "open vsx",
      "edit colors",
      "color editor",
      "change accent",
      "dark mode",
      "light mode",
      "follow system",
    ],
    body: `A theme changes how all of Threadlines looks: its colors, its fonts, and optionally live art behind the app, with the chat and Settings on frosted glass in front. A device picks its theme in {place:settings.appearance}, and with {place:appearance.sameEverywhere} on (the default) its pick becomes every such device's theme; a theme kept once is in this computer's library on every device.

System follows the computer's light or dark setting. In {place:appearance.systemThemes} the user picks the theme System shows in each mode (a light one and a dark one: built in, a starter or one of theirs), and the app switches between them when the computer does; picking one switches the device to System, and its reset goes back to plain Light and Dark. A light or dark theme's options in the gallery also have "Use when my computer is light" (or dark), and while System is in use the gallery marks the themes it shows. Setting the theme to "system" brings that pair back.

When the user asks to choose both themes, send one settings_change for {place:appearance.systemThemes} with value {"light":"Meadow","dark":"Aurora"}, using the requested names. Approval turns on System and keeps the previous themes in the library. To delete one saved theme, send a separate settings_change for {place:appearance.themes} with value {"deleteSavedTheme":"Dusk"}, using its exact name. Only the user's Delete confirmation removes that copy across computers. Use one action per card and wait for the answer before asking again.

An agent makes one with preview_theme (screenshots of the app wearing it, its readability checks and what its art costs) and offers it with show_theme: a row in the chat with Try it. Trying shows a bar at the top of the window, Keep or Undo, and it switches back by itself after 15 seconds (for a new version of a theme already kept from the same offer in that chat, the bar asks to Update that copy, with Keep both to add another); Esc, a reload or closing the window undo it too (while the /theme picker is open, a preview waits for its ✕ or Esc instead). The Settings gallery, the composer's /theme and an imported ${THEME_FILE_EXTENSION} file start the same trial. New theme, in /theme or in Settings, puts the start of a request in the message box ("Make me a Threadlines theme that feels like") with a few ideas to finish it (Settings opens a general chat for it); sending it asks the agent for one. In Settings, the options on a theme's picture rename it, duplicate it to change a copy, export a file to share, copy the request it was made from, or delete it; starters can be duplicated and exported. An exported file never says which thread made the theme and leaves the request out unless the user includes it; its author can add a credit (name, link, CC BY or CC0), which importing shows, and a theme that already has one keeps it.

The Showcase, beside Your themes in {place:settings.appearance}, lists themes people shared, reviewed before they're listed; clicking one starts the same trial. Share to Showcase…, in a theme's options, opens a public pull request to the Threadlines/themes repository from the GitHub account this computer is signed in to with gh, after showing what gets published. It's public the moment it's shared, under that account's name but without its email. It needs a CC BY or CC0 license, fonts that carry their own copyright and license, and no parts this version doesn't know; the theme's picture then says In review, In the Showcase, Taken back or Not added. For a theme you already shared, Update in Showcase… (or picking it in the share dialog) opens a pull request that updates its folder in place instead of adding a duplicate, leaving its metadata untouched. Until a share or update is merged, Take back from Showcase… (or Take back update…), in the same options, closes the pull request; GitHub keeps the closed one. Agents can't share or take back for the user.

Edit colors…, in a theme's options in {place:settings.appearance} (Light and Dark too) or "Edit theme colors…" in the command palette, opens a panel beside the app with the theme's own colors (background, text, quiet text, accent, text on accent, and the optional borders, status, code background and selected text). Every change shows across the app at once; Cancel or Esc puts back what was there. Each color says where it's hard to read, and Fix for me moves those colors a little until they read. Pick from the app, then a click anywhere, says which of those colors paints that spot. Save updates a theme in the library; any other is saved as a new theme.

VS Code, the third tab there, searches the Open VSX store for VS Code color themes under an open license. Clicking one lists the themes in it: pick one to try it the same way, or several to add them to the library. They bring the colors over (app, code and terminal), never fonts or art; a color that would be hard to read moves a little, and the dialog says how many did. The theme credits its author and keeps the extension's license. Import takes a VS Code theme file too. An agent finds one with find_vscode_theme, which saves each theme as a file in the chat's page assets folder for show_theme.

${THEME_FORMAT_GUIDE}

${THEME_ART_CONTRACT_GUIDE}

${THEME_ART_RULES_GUIDE}

${THEME_DESIGN_GUIDE}

The art is walled off: it runs in a worker in a sandboxed frame with no network, sees only agent counts, the theme's colors, and while live, rounded click coordinates in the app window (plus pointer coordinates when a theme opts into hover, never keystrokes, text, titles or click targets), and Threadlines stops it when it fails, gets too heavy, or nobody is looking. The frame raises the glass tint under text as needed, so text stays readable whatever the art draws, up to the last quarter of {place:appearance.glass}. That slider (Solid to Clear, the theme's own in the middle, the same slider in the /theme picker) sets how much of the art shows through the glass on every page; in its last quarter the frost and that extra tint fade out, so at Clear the art shows as it is and busy art can make text hard to read. Appearance also has {place:appearance.motion} (Live or Still) and {place:appearance.sameEverywhere}, on unless the user turns it off: picking a theme on a device with it on switches every other device with it on, phones and other computers included, and a device that turns it on takes the theme they share. Phones never animate the art: they draw one frame of it at the phone's own size. Switching a device to a theme by name, when the user asks, is a settings change to {place:appearance.theme}.`,
  },
  {
    id: "changing-settings",
    title: "Agents changing settings",
    keywords: [
      "change setting",
      "turn on",
      "turn off",
      "switch",
      "theme",
      "dark mode",
      "card",
      "default model",
      "alerts",
    ],
    body: `An agent can change many settings when you ask: the theme, streaming replies, the model new threads start with, the writing model, which alerts you get, where links open and more (the guide says which, place by place). A model it picks starts at that model's default reasoning, and it can't pick a provider billed per use. It puts a card above the message box listing each change, from what to what, and where it lands: this computer's settings, or the app you accept it in, since settings like {place:appearance.theme} are kept by each app. Alert switches change only where alerts are on (a phone or a browser), and {place:general.openLinksIn} only in the desktop app; the card says so if you're somewhere else. Nothing changes until you press Change or, for one saved theme, confirm Delete on a separate card. Not now changes nothing. The agent hears how it went at its next turn. The theme can also be one from the theme library, by name; a theme new to that device starts as a trial with Keep and Undo (see \`themes\`).

Settings that give agents more reach ({place:threads.agentThreads}, {place:threads.enableRooms}, access levels, linked computers, plugins and sign-ins), that archive or delete threads, or that share data ({place:general.usageAnalytics}) are yours alone: an agent links them for you instead.`,
  },
  {
    id: "secret-requests",
    title: "Agents ask for keys on a card",
    keywords: [
      "api key",
      "token",
      "password",
      "secret",
      "env file",
      ".env",
      "credentials",
      "paste key",
    ],
    body: `When an agent needs an API key, token or password, it asks on a card above the message box instead of in chat. The card shows the name, the agent's reason, and, in Threadlines' own words, where the key goes: a NAME=value line in a git-ignored env file in the thread's folder (like .env.local), or a private file for the agent's commands that is removed after 24 hours. Save sends it to the thread's computer; Not now saves nothing. The agent hears the outcome, never the value.

What this promises: Threadlines doesn't put the key in the chat, its stored events, logs or other apps. What it doesn't: the agent runs as you on that computer, so it can still read the file, and if it prints the key, the model sees it. A key pasted into chat is already in the conversation; replace it if that matters. Answering needs an encrypted connection to that computer. Archiving, moving or deleting the thread removes its private files, and a saved row for a private file has Remove now.

If the agent later prints a saved key, or a tool reads it, Threadlines replaces it with [NAME hidden] before it stores, logs or shows that text, and a row in the thread says so. An agent's message to another agent or thread, a page, or a command it asks you to run is refused while it holds one. The model may still have seen it, and the provider's own transcript keeps it; replace the key if that matters. Keys under 8 characters, or made only of letters or only of digits, aren't hidden. Your terminal, files in the project and voice audio aren't covered, and a key changed by hand in the env file is hidden from the next restart.`,
  },
  {
    id: "cpu-by-thread",
    title: "Which thread is using the CPU",
    keywords: ["cpu", "battery", "drain", "slow", "fan", "hot", "processes", "energy", "usage"],
    body: `{place:diagnostics.cpuByThread} lists, busiest first, where this computer's CPU goes: one row per thread, one for Threadlines itself, and one for a provider whose single process serves all its threads. Its first line says how many of the computer's cores are busy in total.

A thread's row counts its agents, what they started (test runs, browsers, builds, also ones left running after their parent ended) and its terminals. Rows are sorted by the average over the last minute, and CPU reads the way Activity Monitor shows it: 100% is one full core. Clicking a thread's name opens it; the arrow shows its busiest processes.

It measures only while the section is on screen, so it can't show what ran before it was opened. OpenCode runs one shared process for every thread, so its work shows as one OpenCode row, not per thread. On Windows, a process that left its agent's process tree isn't found.`,
  },
  {
    id: "updates",
    title: "Updates and release tracks",
    keywords: ["update", "version", "nightly", "stable", "release", "what's new", "bug", "report"],
    body: `The desktop app updates itself. When an update is ready, a notice says so with a button to restart into it. If agents are working on this computer, the prompt that button opens also offers Restart when agents finish. Threadlines then restarts after 30 seconds with no agent work. An agent waiting for an approval or a reply counts as working. Commands in terminals don't: the restart stops them. Clicking the update button again shows what it's waiting for, with Restart now and Don't restart. The wait ends after 8 hours, or when a different update replaces the downloaded one, and a notice says so. Quitting Threadlines clears the request. If an update needs a database migration that takes more than a couple of seconds, a small status window shows live step progress and closes on its own once the main window opens; quitting while it runs is safe, and already completed steps are kept for the next launch. The app's version and which releases it follows (stable, or nightly builds with the newest changes) are in {place:general.about}; its Version row opens What's new.

To report a bug, {place:general.reportProblem} opens a short form in the app, with the version and setup filled in. When the computer is signed in to GitHub, Post report puts it on Threadlines' GitHub issues from the user's own account, so GitHub tells them about replies. Signed out, they can sign in from the form or finish on GitHub's form, which opens with what they wrote. Reports are public. The search box (Report a problem), the new-thread screen, the "Something went wrong" screen and the Help menu in the desktop app open the same form. {place:general.github} links to the open-source repository to star or sponsor Threadlines.`,
  },
];

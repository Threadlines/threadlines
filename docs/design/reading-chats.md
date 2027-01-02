# Agents reading your other chats

Issue #1894. An agent in any chat can find and read any other chat on this computer or a
linked one, as far as you allow it. Reading never wakes the other agent, restores an
archived chat, or lets the asking agent send, run or approve anything.

## Who decides

The computer that holds a chat decides who reads it, and checks on every call. It never
takes the asking computer's word that you said yes.

| Asking agent                  | Setting                                                                                                                               | Default   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Same project, same computer   | None while "Starting threads" is on. It reads these today, and a General Chat reads other General Chats. Archived ones now count too. | Allowed   |
| Any other chat, same computer | `agentChatReading`: Off, Ask first, Allowed                                                                                           | Ask first |
| A linked computer             | `relay_devices.link_read_access` on the holder: Off, Ask first, Allowed                                                               | Ask first |

- Read access is separate from the link's access for starting work. No existing link gains
  reading by having Allowed there. Until you choose, a link that is Off for work is Off for
  reading too. Any other link is Ask first.
- Threads a link started stay readable through `peer.thread.read`, unchanged.
- With "Starting threads" Off, reading still works by its own setting. Same-project chats then
  follow `agentChatReading` too, so nobody who turned threads off gets silent reads.
- Loosening either setting needs a trusted client, the same as Allow. Tightening doesn't. A
  browser that changes a link's work access can't loosen reading through the default above: the
  reading access in effect is stored first. The app saves the setting by itself, so a refusal
  can't take other settings' changes with it.
- Unlinking turns reading Off along with work.

Not covered, on purpose:

- Chats another computer's agent started here, or that moved here and nobody here has
  written in, have no thread tools (`isLinkFenced`). They get no reading either.
  Otherwise a linked computer could read through them what it may not read itself.
- An agent limited by outside work reads only chats in its limit's projects, on this computer,
  and no General Chats. The limit is applied to every target, over Allowed and over earlier
  grants.
- Side answers and reviewers have no thread tools.
- OpenCode shares one tool connection across a folder. If any chat sharing it is fenced, none
  of them read. While several share it, the server can't tell which one asks, so it reads only
  what a setting allows: no grant counts and no request is made. `ChatReadAsker.shared` tells a
  linked holder the same.
- A search that contains one of the user's saved keys is refused, like any other tool call that
  would send one on.

## Ask first

The holder keeps two tables (migration 155), used for local and linked askers alike.

- `chat_read_requests`: who asks (link device, or null for this computer), the asking
  chat's id and title, the agent and its participant id, the AI provider that would get the
  text, what for (the search words or "read"), the exact chat ids it covers, state, the ids
  declined, created, expires (24 h). Answered ones are kept 7 days.
- `chat_read_grants`: link device or null, asking chat id, provider key, exact chat ids,
  created, expires (24 h).

A linked asker, or this computer, has at most 50 requests open here.

The provider key is the provider instance plus the company behind the model. Pi and OpenCode
reach several through one instance, so there it comes from the model's id.

Rules:

1. A grant covers exact chats, for one asking chat and one AI provider, for 24 hours. A new
   chat, or a switch to another provider, asks again. New messages in a granted chat are
   included. The card says all of this.
2. One open request per asking chat, provider and holder. Another call adds its chats to it, up
   to 5,000. A chat the agent asked for by id goes first, so a full request still shows it.
3. The answer carries the ids you ticked and the ids you were shown. Ticked ones are granted,
   the other shown ones are declined, and the request closes. Ids added after the card was
   drawn go on to a new request.
4. Declined chats aren't asked about again until you next write in the asking chat. Only a
   message you wrote counts, never the one that resumes the agent. A search needs more: it
   leaves them out until the agent passes `askAgain`, for when your message asks for them, so a
   follow-up about one chat doesn't bring the card back. Without it, the asker sends no time
   at all, which every version reads as "still declined". Both affect only repeat cards, never
   access. Your newest answer about a chat replaces an earlier no.
5. Nothing about a protected chat leaves before you allow it. The holder doesn't run the
   search words, `since` or the project name against protected chats, so `waiting_for_user`
   says only that some exist. A project name just decides what the card has ticked, except that
   an agent naming its own project asks only about that one. The answer then always says that
   other projects with the name may be missing, whether or not there are any. Titles inside a readable chat (its
   parent, who wrote to it) are named only if they are readable. Opening a chat by id gives one
   answer for a chat that doesn't exist and one that can't be asked about, so ids can't be
   probed.
6. Allow needs a trusted client (`trustedReadClient.ts`): the app's own window on this
   computer, a paired phone or tablet, or the desktop app on another computer. Never a desktop
   browser, on any computer, since the asking agent may be driving it. Without the relay, a
   phone counts only from another address, and so does the desktop app where this computer has
   a window of its own. A linked computer's server never counts. Don't allow works anywhere.
   The desktop app is told from a browser by its name and by signing in with a token, which a
   page can't do. Over SSH it signs in through a tunnel, so it sends its name itself, and a
   sign-in that was saved without one learns it at the next connection.
7. Checked again when you answer and on every read: chat still there, access not Off, grant
   not expired. Setting access to Off, or removing the link by any path, deletes its grants. A
   restart does the same for anything that was turned off or removed while the server was down.

### Telling the agent

No tool waits. The call returns what it could read plus "waiting for the user", and the
agent finishes its turn. When you allow anything, the asking computer steers a short message
into the running turn or starts a follow-up (as a saved key does), to the agent that asked.
Its ids come from the request, so a restart can't send it twice. The answers one message covers
are marked together (`chat_read_asks.told_key`) before it is sent, and removed together after.
It is skipped when the chat is archived, moving or gone, or that agent left. A decline, or an
Allow with nothing ticked, doesn't wake it.

For a linked holder, the asking computer keeps the open request ids (`chat_read_asks`) and
polls `peer.chats.requests`: every 10 s for 10 minutes, then every minute until the holder
gives a final state. The app also nudges it right after an answer. It trusts only the holder's
reply. When an answer passed later chats on to a new request (rule 3), the asker follows it there,
at most 10 times in a row (`carries`), so a faulty computer can't keep an agent busy.

## Finding and reading

One new tool, `thread_search`, and `computer` on `thread_read`.

`thread_search { query?, computer?, project?, since?, next?, askAgain? }`

- Asks every usable link and this computer at once, 10 s each. One that is offline or slow
  doesn't hold back the rest.
- With words: chats whose title or one message has all of them, using the existing trigram
  index. Without: chats by last activity. Open and archived, every project, General Chats,
  child and scheduled threads. Never the asking chat itself.
- 20 chats per page and up to 3 matches each, ordered by last match, then id. The first page
  fixes a ceiling (the last change this computer had recorded) and later pages count only what
  was there by then, so a chat that gets a reply between pages can't jump past the cursor.
- `since` takes the `checkpoint` of an earlier search, or a time. A checkpoint holds each
  computer's ceiling. A new table, `chat_message_changes`, numbers each finished message when it
  is written or its text changes (kept by triggers, like the search index), so late answers,
  edits and moved-in history all count as new. A computer that wasn't fully checked keeps its
  older checkpoint. One where some chats couldn't be read is marked in the checkpoint, and the
  next `since` says that older messages in the rest aren't listed.
- Plans are searched too. Words under 3 letters can't use the index, so a search with only
  those scans the text off the main thread.
- A reply still being written isn't indexed. Its chat is reported as still being written.

Every answer has `computers`, one line for each computer:

`checked` | `partly` (more pages, or some chats not allowed) | `waiting_for_user` |
`declined` | `off` | `offline` | `too_old` | `failed`, with `through` (its clock at the
check) and a short reason. If nothing matched and any line isn't `checked`, `detail` says
"No matches in the chats I could check."

`thread_read` finds the chat by id: this computer, then the named or every linked one. It
adds:

- `from: "start"`, to read a chat from its first message. Without it you get the newest page
  and a gap that says earlier messages were left out.
- `final`: the last agent message of a turn that has ended, as the chat shows it.
- `gaps`: what the page leaves out, such as a reply still being written, plans (readable by
  `messageId`), pages, side answers a move left behind, or earlier history in a forked chat.
- A chat id that isn't found names the computers that couldn't be asked or have reading Off.
- Permission refusals (`not_allowed`, `asked_user`) are outcomes. A chat that opened with
  text missing is `ok` with `gaps`.

### Moved chats

A move leaves a read-only copy and makes a new chat with new ids. When a match is in a
left-behind copy (`move.movedAway`), the asking computer checks whether it can read the new
one (`peer.chats.readable`). If it can, and that computer is part of this search, the copy's
matches that moved are dropped, since the new chat has them plus later replies. Matches a move
leaves behind (side answers, plans past the newest 100) stay. If it can't, the whole copy stays
with a gap: "Continued on Build PC, which I couldn't check."

### Links

Each result has a `link` the agent can put in its answer:
`[Title](threadlines-chat:<environmentId>/<threadId>)`. The chat shows it as a chip and opens
the chat there. Archived chats open in the read-only archive view. If this app isn't connected
to that computer, the chip says so and doesn't open.

## Between computers

New peer calls: `peer.chats.search`, `peer.chats.read`, `peer.chats.readable`,
`peer.chats.requests`. The descriptor says `chatReads: true`. Without it the computer is
`too_old` and never called. The link's device comes from the session, never the payload. The
payload's names (chat title, agent, provider) are shown as what that computer says.

Pages stay under 256 KB as sent, with a cursor for the rest. The existing 50-message and
20,000-character limits hold. A computer that can't be reached is `offline`, never `too_old`.
The app checks its own `chatReads` capability before it subscribes.

## App

- `chatReads.subscribe` (own RPC group): each computer's open requests and current grants, and
  `waiting`, the requests its own agents have open on linked computers.
  `chatReads.chats` lists one request's chats, `chatReads.respond` answers,
  `chatReads.revoke` ends a grant.
- **Card in the asking chat.** Joins the open requests of every computer the app is
  connected to. "Claude wants to read your other chats", what for, the AI provider the text
  goes to, then each computer with its projects and chats to tick. Allow, Don't allow.
  Allow covers every ticked chat, so when the filter hides some the card says how many and
  can untick them.
  A computer the app can't reach is listed as "Open Threadlines on Build PC to allow chats there."
- **Sidebar.** The asking chat shows as needing you, also when only another computer can take the
  answer. A request whose chat this app doesn't list gets a row of its own in the inbox.
- **Fleet.** The link's controls get "Read chats" beside the one for starting work.
- **Settings, Agent abilities.** "Agents reading your other chats", and the agents that can read
  chats now, each with Remove. Also lists what this computer's agents may read on other
  computers the app is connected to, since approvals are kept there.

## Tests that must exist

- Holder refuses: Off, Ask first without a grant, another chat's grant, another provider's
  grant, an expired grant, another device's grant, a removed link.
- A partial answer grants only the ticked ids, and ids added after the card was read stay
  private. A declined chat's title, count and text never reach the asking agent.
- An untrusted client can't allow.
- Reading and searching write no event to the chat that is read, and leave it archived.
- Before approval, the answer is the same whether or not a protected chat matches.
- An untrusted client can't loosen either setting.
- An agent limited by outside work can't read past its projects through Allowed or a grant.
- Paging returns every match once while new messages arrive.
- `since` finds an answer that finished after the last check.
- One computer offline, one waiting, one allowed: the allowed one's results still come back.
- A moved chat counts once, its later replies are kept, and a side answer left behind is found.
- Allowed remote request resumes the asking chat once, also after a restart. An Allow with
  nothing ticked doesn't resume it.
- Chats sharing one tool connection can't use each other's grants.
- A missing chat and one that can't be asked about get the same answer.
- Access turned off while the server was down leaves no grant behind.
- An older computer is reported as too old and isn't called.

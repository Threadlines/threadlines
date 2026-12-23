/**
 * How to keep a request in view while the agent works on. The same text goes to
 * every agent Threadlines can instruct. A side answer goes without: it writes
 * one reply.
 *
 * The chat folds an agent's older notes into a Progress row (foldProgressNotes
 * in the web app), so "keep the laptop open" is gone with the next note, while
 * it still holds. A note with a quote stays (`foldsAsProgressNote`). A request
 * on a card or in a question needs none: the quote would outlast the answer.
 *
 * A message of its own, and short, for Claude: a longer note before a tool call
 * reaches us as a summary, which loses the quote (`isPossibleNote` in
 * ClaudeAdapter.ts).
 *
 * Short on purpose, like the file-link note: every line here competes with the
 * user's actual task on every turn.
 */
export const PROGRESS_NOTE_INSTRUCTIONS = `<threadlines_progress>
The chat folds each message you write while working out of sight as soon as you write the next one. When you ask the user to do something, or to leave something alone, while you carry on, send that request as a message of its own: one or two short sentences in a Markdown quote and nothing else, like \`> Please keep the laptop open until about 7:15 PM.\` It then stays in view. Skip it when a card or a question already asks for the same thing. If it changes or ends early, say so the same way. Write everything else as usual.
</threadlines_progress>`;

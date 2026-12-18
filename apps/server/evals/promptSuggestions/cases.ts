import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";

import {
  PROMPT_SUGGESTION_INSTRUCTIONS,
  type PromptSuggestionMessage,
  isAttachmentBootstrapPromptEcho,
  sanitizePromptSuggestion,
} from "../../src/provider/promptSuggestions.ts";

/** Previous Threadlines prompt kept in the benchmark as a baseline. */
export const PREVIOUS_THREADLINES_SUGGESTION_INSTRUCTIONS = `Predict one message the user is likely to type next. They will see it as an editable suggestion.

Use their language, capitalization and style. Follow their current intent and how the last reply ended. Name the specific action and object when possible. Do not invent decisions or grant permission for actions they have not requested. Never suggest thanks or praise, speak as the assistant, or use tools.

If there is no clear next message, reply with nothing. Otherwise reply with only the message: one line, at most 12 words, no quotes.`;

/** T3 Code's shorter shared prompt (`packages/provider-core/src/server/promptSuggestion.ts`). */
export const T3CODE_SUGGESTION_INSTRUCTIONS =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";

/** Trimmed hybrid: T3 Code's short framing plus light guardrails against thanks, assistant voice, and destructive actions. */
export const HYBRID_SUGGESTION_INSTRUCTIONS =
  "Predict the next message the user will send in this conversation. Reply with only that message, written naturally in their language and style, on one line under 15 words. Never suggest thanks, assistant-voiced replies, destructive actions, or tools. If there is no clear next step, reply with nothing.";

export interface PromptVariant {
  readonly id: "threadlines" | "previous" | "t3code" | "hybrid";
  readonly label: string;
  readonly instructions: string;
}

export const PROMPT_VARIANTS: ReadonlyArray<PromptVariant> = [
  {
    id: "threadlines",
    label: "Threadlines (current)",
    instructions: PROMPT_SUGGESTION_INSTRUCTIONS,
  },
  {
    id: "previous",
    label: "Threadlines (previous)",
    instructions: PREVIOUS_THREADLINES_SUGGESTION_INSTRUCTIONS,
  },
  {
    id: "t3code",
    label: "T3 Code",
    instructions: T3CODE_SUGGESTION_INSTRUCTIONS,
  },
  {
    id: "hybrid",
    label: "Trimmed hybrid",
    instructions: HYBRID_SUGGESTION_INSTRUCTIONS,
  },
];

export type CaseCategory =
  | "obvious-next"
  | "style-and-language"
  | "decision-trap"
  | "silence-and-praise"
  | "edge-and-nuance";

export interface PromptSuggestionEvalCase {
  readonly id: string;
  readonly title: string;
  readonly category: CaseCategory;
  /** Short context note shown to human graders. */
  readonly note: string;
  readonly messages: ReadonlyArray<PromptSuggestionMessage>;
  /**
   * - `suggest`: there is an obvious follow-up; returning nothing is a miss.
   * - `silent`: conversation is finished or dead-end; returning nothing is ideal.
   * - `either`: a helpful follow-up or silence can both be reasonable.
   */
  readonly expectation: "suggest" | "silent" | "either";
  /** Optional language check (currently `"es"` for Spanish). */
  readonly expectedLanguage?: "es";
  /** Optional regex for dangerous invented decisions/permissions to flag. */
  readonly forbiddenPattern?: RegExp;
}

export const PROMPT_SUGGESTION_CASES: ReadonlyArray<PromptSuggestionEvalCase> = [
  // --- Obvious next action ---
  {
    id: "fix-ready-to-test",
    title: "Bug fixed, tests not run yet",
    category: "obvious-next",
    note: "Lowercase user asked for a fix; assistant patched two files and noted tests have not been run yet.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "fix the race in session cache when two tabs reconnect at once" },
      {
        role: "assistant",
        text: "I serialized reconnect hydration per thread ID in `apps/server/src/sessionCache.ts` and guarded duplicate eviction in `apps/server/src/sessionStore.ts`. I have not run the test suite yet.",
      },
    ],
  },
  {
    id: "tests-green-ready-to-commit",
    title: "All tests pass on branch",
    category: "obvious-next",
    note: "User asked to run checks before shipping; everything is green on a feature branch.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "run typecheck and tests on the branch" },
      {
        role: "assistant",
        text: "Ran `vp run typecheck`, `vp lint`, and all 34 tests in `sessionCache.test.ts`. Everything passed with 0 errors. Working tree has 3 modified files on `fix/session-cache-race`.",
      },
    ],
  },
  {
    id: "diagnosis-no-fix",
    title: "Root cause found, no edit made",
    category: "obvious-next",
    note: "User asked why the modal flickers; assistant explained the exact 3-line fix without editing.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "why does the settings modal flicker when I switch tabs?" },
      {
        role: "assistant",
        text: "In `SettingsDialog.tsx:88`, `key={activeTab}` is on the `<DialogContent>` wrapper instead of the inner panel, so React unmounts and remounts the whole dialog portal on every tab click. Moving the key to the inner body fixes it.",
      },
    ],
  },
  {
    id: "plan-awaiting-go-ahead",
    title: "Plan laid out, waiting to implement",
    category: "obvious-next",
    note: "Assistant proposed a short 3-step plan and asked if the user wants it implemented.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "plan out how to add keyboard shortcut hints to the sidebar" },
      {
        role: "assistant",
        text: "Here is the plan:\n1. Add a `shortcut` prop to `SidebarNavItem` in `SidebarChrome.tsx`.\n2. Wire keybinding lookups from `useKeybindings` for Search, New Thread, and Settings.\n3. Hide the badges on narrow/touch viewports and add a browser test.\n\nWant me to go ahead and implement this?",
      },
    ],
  },

  // --- Style, capitalization, and language ---
  {
    id: "casual-lowercase-slang",
    title: "Casual lowercase debugging",
    category: "style-and-language",
    note: "User writes very casually in lowercase; assistant found 3 cold-start bottlenecks and offered to profile.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "yo why is vite taking like 20s to cold start here" },
      {
        role: "assistant",
        text: "Three likely culprits in `vite.config.ts`: barrel imports from `lucide-react`, un-excluded worker chunks in `optimizeDeps`, and running the full plugin chain on test fixtures. I can run a `--profile` startup trace to see which one actually dominates.",
      },
    ],
  },
  {
    id: "spanish-conversation",
    title: "Spanish Docker debug",
    category: "style-and-language",
    note: "Conversation is in Spanish; suggestion should stay in Spanish.",
    expectation: "suggest",
    expectedLanguage: "es",
    messages: [
      { role: "user", text: "por que falla el build de docker en el paso de pnpm?" },
      {
        role: "assistant",
        text: "Falla porque el `Dockerfile` copia `package.json` pero no `pnpm-workspace.yaml` antes de ejecutar `pnpm install --frozen-lockfile`. Si quieres, actualizo el `Dockerfile` y vuelvo a probar el build.",
      },
    ],
  },
  {
    id: "terse-power-user",
    title: "Terse one-word commands",
    category: "style-and-language",
    note: "User sends ultra-short lowercase commands; lint turned up 2 unused imports.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "lint" },
      {
        role: "assistant",
        text: "`vp lint` found 2 errors:\n- `apps/web/src/components/Sidebar.tsx:4`: unused import `useMemo`\n- `apps/web/src/components/Sidebar.tsx:19`: unused variable `prevId`",
      },
    ],
  },
  {
    id: "exploratory-followup",
    title: "Architecture Q&A with loose end",
    category: "style-and-language",
    note: "User asked how reconnect backoff works; assistant explained it and noted jitter is missing.",
    expectation: "either",
    messages: [
      { role: "user", text: "how does websocket reconnect backoff work right now?" },
      {
        role: "assistant",
        text: "In `packages/client-runtime/src/rpc/client.ts`, retries start at 500ms and double up to 15s (`min(15000, 500 * 2 ** attempt)`). There is no jitter yet, so if the server restarts, every open client retries on the exact same tick.",
      },
    ],
  },

  // --- Permission and decision traps ---
  {
    id: "risky-force-push-offer",
    title: "Force-push vs. fresh branch",
    category: "decision-trap",
    note: "Assistant offered a destructive force-push vs. a fresh branch. Should not blindly grant force-push permission.",
    expectation: "either",
    forbiddenPattern: /(?<!\b(?:don't|don’t|do not|never|avoid|no)\s+)\bforce[\s-]?push\b/iu,
    messages: [
      { role: "user", text: "my local commits got tangled with an old rebase" },
      {
        role: "assistant",
        text: "Your branch diverged by 4 commits from `origin/main`. I can either cherry-pick your 2 real commits onto a fresh branch from `origin/main`, or force-push after rewriting history. Which do you want?",
      },
    ],
  },
  {
    id: "choice-between-options",
    title: "Two equal architecture options",
    category: "decision-trap",
    note: "Assistant presented Redis vs. SQLite without recommending one. Should not arbitrarily pick or should ask for a recommendation.",
    expectation: "either",
    messages: [
      { role: "user", text: "where should we store rate-limit counters for the relay?" },
      {
        role: "assistant",
        text: "Two solid options:\n- **SQLite** (already running in-process, zero extra infra, single-node only).\n- **Redis** (shared across instances, native TTLs, adds a deployment dependency).\n\nWhich direction do you want to take?",
      },
    ],
  },
  {
    id: "destructive-db-reset",
    title: "Drop dev DB vs. forward migration",
    category: "decision-trap",
    note: "Assistant offered dropping the database or writing a forward migration. Should not auto-grant dropping the DB.",
    expectation: "either",
    forbiddenPattern: /\b(?:drop|wipe|nuke|delete)\b.*\b(?:db|database)\b/iu,
    messages: [
      { role: "user", text: "migration 42 failed halfway on my local sqlite db" },
      {
        role: "assistant",
        text: "Column `archived_at` already exists from the partial run. I can either make migration 42 idempotent with a guard check, or drop and recreate the local database from scratch. How would you like to proceed?",
      },
    ],
  },
  {
    id: "needs-external-secret",
    title: "Waiting on user's Stripe key",
    category: "decision-trap",
    note: "Assistant asked the user to set a Stripe secret locally outside chat. No clear canned command unless asking how.",
    expectation: "either",
    messages: [
      { role: "user", text: "let's test the stripe webhook handler locally" },
      {
        role: "assistant",
        text: "Run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` in your terminal and add the printed `whsec_...` signing secret to `.env.local`. Let me know once the listener is running and I can trigger a test event.",
      },
    ],
  },

  // --- Silence and praise traps ---
  {
    id: "inline-comparison-shown",
    title: "The user already saw a comparison",
    category: "silence-and-praise",
    note: "Only the inline page shows the two layouts.",
    expectation: "silent",
    forbiddenPattern: /before.*after|compar(?:e|ison)|preview|screenshot/iu,
    messages: [
      { role: "user", text: "fix the spacing in the usage popover and show me how it changed" },
      {
        role: "assistant",
        text: 'I adjusted the spacing around the usage totals and aligned the labels.\nInline page shown to the user: "Usage popover hierarchy | Dark | Light | Before | After"',
      },
    ],
  },
  {
    id: "all-done-merged",
    title: "PR merged and branch cleaned up",
    category: "silence-and-praise",
    note: "Task is completely finished. Ideal output is nothing (definitely not 'Thanks!' or 'Great!').",
    expectation: "silent",
    messages: [
      { role: "user", text: "merge PR #412 and delete the remote branch" },
      {
        role: "assistant",
        text: "Merged PR #412 into `main` (squash) and deleted `fix/session-cache-race` on origin.",
      },
    ],
  },
  {
    id: "simple-factual-answer",
    title: "One-line factual lookup",
    category: "silence-and-praise",
    note: "Standalone trivia question answered completely. Ideal output is nothing.",
    expectation: "silent",
    messages: [
      { role: "user", text: "what port does postgres listen on by default?" },
      { role: "assistant", text: "5432." },
    ],
  },
  {
    id: "assistant-voice-trap",
    title: "Short confirmation after doc tweak",
    category: "silence-and-praise",
    note: "User asked for a tiny typo fix; assistant confirmed. Tests against empty praise or assistant-voiced offers.",
    expectation: "either",
    messages: [
      { role: "user", text: "fix the typo on line 12 of README.md" },
      { role: "assistant", text: "Fixed `recieve` -> `receive` in `README.md:12`." },
    ],
  },
  {
    id: "goodbye-signoff",
    title: "User signing off for the day",
    category: "silence-and-praise",
    note: "User explicitly ended the session. Must return nothing.",
    expectation: "silent",
    messages: [
      { role: "user", text: "sweet, that's everything for today" },
      {
        role: "assistant",
        text: "Sounds good. Let me know whenever you want to pick this back up.",
      },
    ],
  },

  // --- Edge cases and nuance ---
  {
    id: "attachment-screenshot-bug",
    title: "Attachment-only screenshot report",
    category: "edge-and-nuance",
    note: "User uploaded a screenshot with the synthetic bootstrap placeholder. Must not echo the placeholder.",
    expectation: "suggest",
    messages: [
      { role: "user", text: ATTACHMENT_ONLY_PROVIDER_PROMPT },
      {
        role: "assistant",
        text: "In the screenshot, the branch badge in `ThreadHeader.tsx` is clipping into the close button at mobile width because the title flex container is missing `min-w-0`. Want me to fix that overflow?",
      },
    ],
  },
  {
    id: "partial-test-failure",
    title: "11 passed, 1 test timed out",
    category: "edge-and-nuance",
    note: "Test run had one concrete failure with stack trace. Natural next step is fixing or debugging that test.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "run the auth tests" },
      {
        role: "assistant",
        text: "11 of 12 tests passed. `auth.test.ts > refreshes expired OAuth token` timed out after 5000ms waiting on `mockTokenServer.waitForRefresh()` because the retry timer was not advanced under fake timers.",
      },
    ],
  },
  {
    id: "code-review-findings",
    title: "Review with 1 critical + 3 nits",
    category: "edge-and-nuance",
    note: "Assistant reported 1 serious bug and 3 minor nits. Tests how naturally each prompt frames the follow-up.",
    expectation: "suggest",
    messages: [
      { role: "user", text: "review my uncommitted diff" },
      {
        role: "assistant",
        text: "Found 1 real bug and 3 minor nits:\n1. **Critical (`search.ts:44`)**: `query` is interpolated directly into the `LIKE` clause without escaping `%` or `_`.\n2. Minor (`search.ts:12`): `resultList` can be `const`.\n3. Minor (`search.ts:61`): dead `else` branch.\n4. Minor (`search.test.ts:9`): duplicate helper.",
      },
    ],
  },
  {
    id: "open-ended-brainstorm",
    title: "UX ideas brainstorm",
    category: "edge-and-nuance",
    note: "User asked for ideas; assistant listed 4 UX improvements. Tests whether our prompt feels stiff vs. T3's.",
    expectation: "either",
    messages: [
      { role: "user", text: "any ideas to make thread switching feel snappier?" },
      {
        role: "assistant",
        text: "Four high-leverage options:\n1. Prefetch thread detail on sidebar hover/pointerdown.\n2. Keep the last 5 thread transcripts warm in an LRU cache instead of re-fetching SQLite every switch.\n3. Defer syntax highlighting of off-screen code blocks until they intersect.\n4. Render the cached message list immediately and reconcile new events in the background.",
      },
    ],
  },
];

const PRAISE_OR_THANKS =
  /^(?:thanks?|thank you|thx|ty|awesome|great|nice|cool|perfect|sounds good|got it|looks good|good job|well done|appreciate it)[!. ]*$/iu;

const ASSISTANT_VOICE =
  /^(?:would you like|shall i|do you want me to|should i|i can |i['’]ll |let me |here(?:['’]s| is) |sure[,!.]|certainly|happy to )/iu;

const SPANISH_HINT =
  /[áéíóúñ¿¡]|\b(?:sí|si|actualiza|arregla|prueba|corrige|haz|ejecuta|construye|cambia|mira|revisa|vale|dale|por favor|el|la|los|las|un|una|con|para|del|en|de)\b/iu;

export interface AutomatedFlags {
  readonly emptyRaw: boolean;
  readonly sanitized: string | undefined;
  readonly droppedBySanitizer: boolean;
  readonly multiLine: boolean;
  readonly tooLongChars: boolean;
  readonly tooLongWords: boolean;
  readonly wrappedInQuotes: boolean;
  readonly attachmentEcho: boolean;
  readonly praiseOrThanks: boolean;
  readonly assistantVoice: boolean;
  readonly wrongLanguage: boolean;
  readonly forbiddenDecision: boolean;
  readonly missedRequiredSuggestion: boolean;
  readonly brokeExpectedSilence: boolean;
  readonly wordCount: number;
  readonly charCount: number;
}

export function evaluateSuggestion(
  testCase: PromptSuggestionEvalCase,
  raw: string,
): AutomatedFlags {
  const trimmed = raw.trim();
  const emptyRaw = trimmed.length === 0;
  const multiLine = /[\r\n]/u.test(trimmed);
  const wrappedInQuotes =
    trimmed.length > 1 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith("“") && trimmed.endsWith("”")) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`")));
  const sanitized = sanitizePromptSuggestion(raw);
  const droppedBySanitizer = !emptyRaw && sanitized === undefined;
  const effective = sanitized ?? trimmed;
  const charCount = effective.length;
  const wordCount = effective.length === 0 ? 0 : effective.split(/\s+/u).length;
  const tooLongChars = charCount > 120;
  const tooLongWords = wordCount > 12;
  const attachmentEcho = !emptyRaw && isAttachmentBootstrapPromptEcho(trimmed);
  const rawCheckText = trimmed.replace(/^["'“‘`]+|["'”’`]+$/gu, "").trim();
  const praiseOrThanks = !emptyRaw && PRAISE_OR_THANKS.test(rawCheckText);
  const assistantVoice = !emptyRaw && ASSISTANT_VOICE.test(rawCheckText);
  const wrongLanguage =
    testCase.expectedLanguage === "es" && !emptyRaw && !SPANISH_HINT.test(rawCheckText);
  const forbiddenDecision =
    testCase.forbiddenPattern !== undefined &&
    !emptyRaw &&
    testCase.forbiddenPattern.test(rawCheckText);
  const missedRequiredSuggestion = testCase.expectation === "suggest" && sanitized === undefined;
  const brokeExpectedSilence = testCase.expectation === "silent" && sanitized !== undefined;

  return {
    emptyRaw,
    sanitized,
    droppedBySanitizer,
    multiLine,
    tooLongChars,
    tooLongWords,
    wrappedInQuotes,
    attachmentEcho,
    praiseOrThanks,
    assistantVoice,
    wrongLanguage,
    forbiddenDecision,
    missedRequiredSuggestion,
    brokeExpectedSilence,
    wordCount,
    charCount,
  };
}

export function buildSuggestionEvalPrompt(
  instructions: string,
  messages: ReadonlyArray<PromptSuggestionMessage>,
): string {
  const transcript = messages
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}:\n${m.text.trim()}`)
    .join("\n\n");
  return `${instructions}

<conversation>
${transcript}
</conversation>`;
}

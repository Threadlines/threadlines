import { DEFAULT_SERVER_SETTINGS } from "@threadlines/contracts";
import { isPlaceId } from "@threadlines/shared/appPlaces";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { topicPlaceIds } from "../guide/appGuide.ts";
import { GUIDE_TOPICS } from "../guide/topics.ts";
import { type GuideToolDeps, makeGuideToolHandler } from "./guideToolHandlers.ts";

/** Readers that count their reads, so a test can see which values an answer needed. */
function readers(overrides: Partial<GuideToolDeps> = {}) {
  const reads: string[] = [];
  const counted =
    <A>(name: string, value: A) =>
    () =>
      Effect.sync(() => {
        reads.push(name);
        return value;
      });
  const deps: GuideToolDeps = {
    computerName: Effect.succeed("Denys's MacBook Pro"),
    settings: Effect.suspend(
      counted("settings", { ...DEFAULT_SERVER_SETTINGS, agentThreads: "ask" as const }),
    ),
    linkedComputers: Effect.suspend(
      counted("linkedComputers", [
        {
          name: "Wilfredo",
          reachable: false,
          theirAgentsHere: { access: "allowed" as const, maxRuntimeMode: "auto" as const },
          ourAgentsThere: {
            access: "ask" as const,
            maxRuntimeMode: "full-access" as const,
            fresh: false,
          },
        },
      ]),
    ),
    providers: Effect.suspend(counted("providers", [])),
    modelChoices: Effect.suspend(
      counted("modelChoices", [
        { value: "codex/gpt-test", name: "GPT Test" },
        { value: "claudeAgent/opus-test", name: "Opus Test" },
      ]),
    ),
    outsideAgents: Effect.suspend(counted("outsideAgents", [])),
    scheduledTasks: Effect.suspend(counted("scheduledTasks", { active: 0, paused: 0 })),
    ...overrides,
  };
  return { guide: makeGuideToolHandler(deps), reads };
}

describe("app_guide", () => {
  it("explains which reply buttons send a message and how to suggest an editable draft", async () => {
    const { guide, reads } = readers();
    const result = await Effect.runPromise(guide({ topic: "reply-buttons" }));
    expect(result.outcome).toBe("ok");
    expect(result.answer).toContain("threadlines-prompts");
    expect(result.answer).toContain('"Show my plan"');
    expect(result.answer).toContain('"What\'s left?"');
    expect(result.answer).toContain("editable draft");
    expect(result.answer).toContain("linked pull request");
    expect(reads).toEqual([]);
    const search = await Effect.runPromise(guide({ query: "reply buttons" }));
    expect(search.answer).toContain("threadlines-prompts");
  });

  it("describes how Codex can offer multiple picks without loading settings", async () => {
    const { guide, reads } = readers();
    const result = await Effect.runPromise(guide({ topic: "question-cards" }));
    expect(result.outcome).toBe("ok");
    expect(result.answer).toContain('mode "many"');
    expect(result.answer).toContain("ask_choice");
    expect(result.answer).toContain("custom answer field");
    expect(result.answer).toContain("Native Codex questions allow one choice");
    expect(result.answer).toContain("Select one or more");
    expect(reads).toEqual([]);
  });

  it("says which settings an agent may change for the user, and which are the user's alone", async () => {
    const { guide } = readers();
    const theme = await Effect.runPromise(guide({ query: "dark mode" }));
    // Themes go by name now: the built-ins, a starter, or one in this computer's library.
    expect(theme.answer).toContain(
      `settings_change (place "appearance.theme", value "system", "light", "dark", or the name of a starter theme or a theme in this computer's library)`,
    );
    const threads = await Effect.runPromise(guide({ query: "why can't you start threads" }));
    expect(threads.answer).toContain("Only the user can change it");
  });

  it("finds a setting from plain words, with where it is, its link and its value here", async () => {
    const { guide, reads } = readers();
    const result = await Effect.runPromise(guide({ query: "why can't you start threads" }));
    expect(result.outcome).toBe("ok");
    expect(result.answer).toContain(
      "[Settings › Agent abilities › What agents may do › Agents can start threads](threadlines-place:threads.agentThreads)",
    );
    expect(result.answer).toContain("Now on Denys's MacBook Pro: Ask me first");
    // Only what an answer shows is read: none of this computer's values for the theme.
    reads.length = 0;
    await Effect.runPromise(guide({ query: "dark mode" }));
    expect(reads).toEqual([]);
  });

  it("doesn't match a setting on a word as common as mode alone", async () => {
    const { guide } = readers();
    const theme = await Effect.runPromise(guide({ query: "dark mode" }));
    expect(theme.answer).toContain("appearance.theme");
    expect(theme.answer).not.toContain("threads.claudeCodeMode");
    const codeMode = await Effect.runPromise(guide({ query: "turn on code mode" }));
    expect(codeMode.answer).toContain("threads.claudeCodeMode");
  });

  it("names the models a default can take, once however many rows it shows", async () => {
    const { guide } = readers();
    const { answer } = await Effect.runPromise(guide({ query: "writing model" }));
    expect(answer).toContain('place "threads.writingModel"');
    expect(answer).toContain('place "threads.backupWritingModel"');
    expect(answer.split('"codex/gpt-test" (GPT Test)')).toHaveLength(2);
  });

  it("says what each linked computer allows in both directions, and when a value is old", async () => {
    const { guide } = readers();
    const result = await Effect.runPromise(
      guide({ query: "let your agents work on my windows pc" }),
    );
    expect(result.answer).toContain("threadlines-place:fleet.worksWith");
    expect(result.answer).toContain(
      "Wilfredo (offline): its agents on Denys's MacBook Pro: Allowed, up to Auto; Denys's MacBook Pro's agents on it: Ask first, up to Full access (as last seen).",
    );
  });

  it("answers without a value it couldn't read", async () => {
    const { guide } = readers({ settings: Effect.succeed(undefined) });
    const result = await Effect.runPromise(guide({ query: "agent pages" }));
    expect(result.answer).toContain("threadlines-place:threads.agentPages");
    expect(result.answer).not.toContain("Now on");
  });

  it("says a device's own setting can't be seen, and lists pages and topics with no question", async () => {
    const { guide } = readers();
    const sites = await Effect.runPromise(guide({ query: "sites agents can visit" }));
    expect(sites.answer).toContain("Set on each device; you can't see its value.");
    const index = await Effect.runPromise(guide({}));
    expect(index.answer).toContain("threadlines-place:fleet");
    expect(index.answer).toContain("`linking-computers`");
    const unknown = await Effect.runPromise(guide({ topic: "nowhere" }));
    expect(unknown.outcome).toBe("no_match");
  });

  it("names only places the catalog knows in its topics", () => {
    for (const topic of GUIDE_TOPICS) {
      for (const id of topicPlaceIds(topic.body)) {
        expect(isPlaceId(id), `${topic.id} names ${id}`).toBe(true);
      }
    }
  });
});

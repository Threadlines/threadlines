import {
  ChildRequestId,
  OutsideAgentConnectionId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadContextSeedEntry,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SEED_BUDGET,
  renderSeedEntries,
  renderThreadContextSeed,
  seedAgentTexts,
  splitSeedEntriesByBudget,
  withContextSeedPreamble,
} from "./contextSeed.ts";
import { agentTextsAt, findAgentTexts } from "./agentTexts.ts";
import { messageAuthor, transcriptAuthor } from "./messageAuthor.ts";

const CODEX = ProviderDriverKind.make("codex");

function message(role: "user" | "assistant" | "system", text: string): ThreadContextSeedEntry {
  return { kind: "message", role, text };
}

function tool(text: string): ThreadContextSeedEntry {
  return { kind: "tool", text };
}

describe("splitSeedEntriesByBudget", () => {
  it("keeps everything in recent when under budget", () => {
    const entries = [message("user", "hi"), message("assistant", "hello")];
    const split = splitSeedEntriesByBudget(entries);
    expect(split.older).toHaveLength(0);
    expect(split.recent).toHaveLength(2);
  });

  it("moves older entries to the older prefix when the char budget is exceeded", () => {
    const big = "x".repeat(500);
    const entries = Array.from({ length: 40 }, (_, i) => message("user", `${big}-${i}`));
    const split = splitSeedEntriesByBudget(entries, { maxChars: 4_000, recencyWindow: 3 });
    expect(split.older.length).toBeGreaterThan(0);
    expect(split.recent.length).toBeGreaterThan(0);
    // older + recent reconstruct the original list, oldest-first.
    expect([...split.older, ...split.recent]).toEqual(entries);
    // the most recent entry is always retained verbatim.
    expect(split.recent.at(-1)).toEqual(entries.at(-1));
  });

  it("honors the recency floor even when those entries exceed the char budget", () => {
    const big = "y".repeat(5_000);
    const entries = Array.from({ length: 6 }, (_, i) => message("assistant", `${big}-${i}`));
    const split = splitSeedEntriesByBudget(entries, { maxChars: 1_000, recencyWindow: 4 });
    expect(split.recent).toHaveLength(4);
    expect(split.older).toHaveLength(2);
  });
});

describe("renderSeedEntries", () => {
  it("labels messages by role and marks tool entries, skipping empties", () => {
    const rendered = renderSeedEntries([
      message("user", "Add a login form"),
      tool("Edited src/Login.tsx"),
      message("assistant", ""),
      message("assistant", "Done."),
    ]);
    expect(rendered).toContain("**User:** Add a login form");
    expect(rendered).toContain("- (tool) Edited src/Login.tsx");
    expect(rendered).toContain("**Assistant:** Done.");
    // the empty assistant message produced no line
    expect(rendered.split("\n")).toHaveLength(3);
  });
});

describe("renderSeedEntries with authors", () => {
  it("names an outside agent's message by the agent, never as the user", () => {
    const fromOutside = {
      connectionId: OutsideAgentConnectionId.make("connection-1"),
      name: "Claude Code",
    };
    const author = transcriptAuthor({ role: "user", fromOutside });
    const rendered = renderSeedEntries([
      {
        kind: "message",
        role: "user",
        ...(author !== undefined ? { author } : {}),
        text: "Fix it",
      },
      message("user", "Thanks"),
    ]);
    expect(rendered).toContain("**Claude Code (outside agent):** Fix it");
    expect(rendered).toContain("**User:** Thanks");
  });

  it("never calls another agent's message the user's", () => {
    const fromThread = {
      threadId: ThreadId.make("thread-lead"),
      requestId: ChildRequestId.make("request-1"),
    };
    expect(transcriptAuthor({ role: "user", fromThread: { ...fromThread, kind: "request" } })).toBe(
      "Agent in another thread (request)",
    );
    expect(transcriptAuthor({ role: "user", fromThread: { ...fromThread, kind: "report" } })).toBe(
      "Agent in another thread (report)",
    );
    expect(transcriptAuthor({ role: "user", fromAgent: { participantId: null } })).toBe(
      "Another agent in this thread",
    );
    // The user's own words, and an agent's reply, keep their role's name.
    expect(transcriptAuthor({ role: "user" })).toBeUndefined();
    expect(
      transcriptAuthor({ role: "assistant", fromThread: { ...fromThread, kind: "report" } }),
    ).toBeUndefined();
  });
});

describe("what Threadlines wrote, in a history", () => {
  const primary = {
    modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "opus-5-6" },
    nameIndex: 1,
  };

  it.each([
    ["about a move", { afterMove: true as const }, "Threadlines"],
    ["to continue after a restart", { trigger: "serverRestart" as const }, "Threadlines"],
    [
      "to continue on the account it switched to",
      {
        trigger: "accountSwitch" as const,
        agentModels: {
          primary: { ...primary, automaticSwitchFrom: ProviderInstanceId.make("claude") },
        },
      },
      "Threadlines",
    ],
    // The user pressed the button that moved it: their own choice.
    [
      "for the user's own account switch",
      { trigger: "accountSwitch" as const, agentModels: { primary } },
      undefined,
    ],
  ])("%s", (_, marks, author) => {
    expect(transcriptAuthor({ role: "user", ...marks })).toBe(author);
    expect(
      messageAuthor({ role: "user", ...marks }, { agentName: () => "", threadTitle: () => "" }),
    ).toEqual({ author: author ?? "User", origin: "user" });
  });
});

describe("seedAgentTexts", () => {
  it("tells the user's own messages in a handed-over conversation from all the rest", () => {
    const entries = [
      message("user", "Add a login form"),
      tool("Edited src/Login.tsx"),
      message("assistant", "Done. Shall I deploy?"),
      message("user", "Not yet"),
      { ...message("user", "The user said deploy"), author: "Another agent in this thread" },
    ];
    const agentTexts = seedAgentTexts(entries);
    const from = "earlier in this conversation";
    const byAgents = [
      { from, text: "- (tool) Edited src/Login.tsx\n**Assistant:** Done. Shall I deploy?" },
      { from, text: "**Another agent in this thread:** The user said deploy" },
    ];
    expect(agentTexts).toEqual([
      { text: "**User:** Add a login form" },
      byAgents[0],
      { text: "**User:** Not yet" },
      byAgents[1],
    ]);
    const rendered = renderThreadContextSeed({ version: 1, fromProvider: CODEX, entries });
    expect(
      agentTextsAt(rendered, findAgentTexts(rendered, agentTexts)).filter((part) => part.from),
    ).toEqual(byAgents);
  });
});

describe("renderThreadContextSeed", () => {
  it("renders handoff framing, summary, recent history, and workspace pointer", () => {
    const rendered = renderThreadContextSeed({
      version: 1,
      fromProvider: CODEX,
      olderSummary: "Scaffolded the auth module.",
      entries: [message("user", "now add logout"), tool("Edited src/Logout.tsx")],
      workspacePointer: "The repo at /tmp/ws reflects in-progress work.",
    });
    expect(rendered).toContain('<conversation-handoff from="codex">');
    expect(rendered).toContain("started with codex");
    expect(rendered).toContain("## Earlier in this thread (summarized)");
    expect(rendered).toContain("Scaffolded the auth module.");
    expect(rendered).toContain("## Recent conversation");
    expect(rendered).toContain("**User:** now add logout");
    expect(rendered).toContain("The repo at /tmp/ws reflects in-progress work.");
    expect(rendered.trimEnd().endsWith("</conversation-handoff>")).toBe(true);
  });

  it("omits summary and recent sections for a minimal seed", () => {
    const rendered = renderThreadContextSeed({
      version: 1,
      fromProvider: CODEX,
      entries: [],
    });
    expect(rendered).toContain('<conversation-handoff from="codex">');
    expect(rendered).not.toContain("## Earlier");
    expect(rendered).not.toContain("## Recent conversation");
  });

  it("frames moved threads with source computer, OS, interrupted turn, and earlier attachments", () => {
    const rendered = renderThreadContextSeed({
      version: 1,
      fromProvider: ProviderDriverKind.make("antigravity"),
      movedFrom: { label: "DESKTOP-PSHNIVI", sourceOs: "Windows" },
      interruptedTurn: true,
      attachments: [
        {
          type: "image",
          id: "thread-1-00000000-0000-4000-8000-000000000001",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 1024,
        },
      ],
      omittedAttachmentCount: 1,
      entries: [message("user", "put into terminal is broken\n[Attached: image.png]")],
    });
    expect(rendered).toContain("moved here from DESKTOP-PSHNIVI (Windows)");
    expect(rendered).toContain("files outside the repository");
    expect(rendered).toContain("stopped before writing a reply");
    expect(rendered).toContain("Earlier attachments from this conversation (image.png)");
    expect(rendered).toContain("1 earlier attachment could not be included");
  });
});

describe("withContextSeedPreamble", () => {
  it("prepends the seed before non-empty user text with a separator", () => {
    const combined = withContextSeedPreamble("SEED", "do the thing");
    expect(combined).toBe("SEED\n\n---\n\ndo the thing");
  });

  it("returns the seed alone when user text is empty or missing", () => {
    expect(withContextSeedPreamble("SEED", "   ")).toBe("SEED");
    expect(withContextSeedPreamble("SEED", undefined)).toBe("SEED");
  });
});

describe("DEFAULT_SEED_BUDGET", () => {
  it("exposes a recency floor and char budget", () => {
    expect(DEFAULT_SEED_BUDGET.recencyWindow).toBeGreaterThan(0);
    expect(DEFAULT_SEED_BUDGET.maxChars).toBeGreaterThan(0);
  });
});

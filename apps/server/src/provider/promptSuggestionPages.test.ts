import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId, ThreadParticipantId, TurnId } from "@threadlines/contracts";
import { participantSessionKey } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";
import { ServerConfig } from "../config.ts";
import { suggestionPageFixture } from "./promptSuggestionPages.test-helper.ts";
import { makeSuggestionPageReader, pageSuggestionText } from "./promptSuggestionPages.ts";

describe("inline pages in isolated suggestions", () => {
  it("prioritizes visible labels, even after long text and embedded images", () => {
    const summary = pageSuggestionText(
      "html",
      `
      <head><title>Private</title><style>.private {color:red}</style></head>
      <script>const privateText = "private"</script><svg><text>private</text></svg>
      <div hidden>private</div><span aria-hidden="true">private</span>
      <div style="display: none">private</div><template>private</template>
      <button onclick="private()">Dark</button><button>Light</button>
      <h2>Before</h2><p>${"long paragraph ".repeat(100)}</p>
      <img src="data:image/png;base64,${"A".repeat(80000)}" alt="Usage &amp; cost">
      <h2>After</h2><button aria-label="Zoom in"></button>
    `,
    );
    expect(summary).toContain("Dark | Light | Before | Usage & cost | After | Zoom in");
    expect(summary).not.toMatch(/private|data:|AAAA|[<>]/i);
    expect(summary.length).toBeLessThanOrEqual(360);
  });

  it("keeps both plain panel captions when the first panel has long prose", () => {
    const prose = Array.from(
      { length: 12 },
      (_, i) => `<p>Usage information and details for the selected account ${i}</p>`,
    ).join("");
    expect(pageSuggestionText("html", `<div>Before</div>${prose}<div>After</div>`)).toContain(
      "Before | After",
    );
  });

  it("reads Markdown headings, image labels and prose without URLs or code", () => {
    const summary = pageSuggestionText(
      "markdown",
      [
        "## Before",
        "![Old usage](data:image/png;base64,AAAA)",
        "## After",
        "[New layout](https://example.com/private)",
        "~~~js",
        "private()",
        "~~~",
      ].join("\n\n"),
    );
    expect(summary).toContain("Before | Old usage | After | New layout");
    expect(summary).not.toMatch(/data:|AAAA|private|https|[<>]/);
  });

  it.effect("selects only the room member's recent published pages for the requested turns", () =>
    Effect.gen(function* () {
      const fixture = yield* suggestionPageFixture;
      const read = yield* makeSuggestionPageReader((yield* ServerConfig).pagesDir).pipe(
        Effect.provide(fixture.layer),
      );
      const threadId = ThreadId.make(crypto.randomUUID());
      const participantId = ThreadParticipantId.make(crypto.randomUUID());
      const turn = TurnId.make("turn");
      yield* fixture.publish(threadId, turn, "primary");
      yield* fixture.publish(threadId, turn, "old", { participantId });
      for (const text of ["first", "second", "third"]) {
        yield* fixture.publish(threadId, turn, text, { participantId });
      }
      yield* fixture.publish(threadId, TurnId.make("unrelated"), "other turn", { participantId });
      yield* fixture.publish(ThreadId.make(crypto.randomUUID()), turn, "other thread", {
        participantId,
      });
      yield* fixture.publish(threadId, turn, "theme", { participantId, kind: "theme" });
      const result = yield* read(participantSessionKey(threadId, participantId), [turn]);
      expect([...result.keys()]).toEqual([turn]);
      expect(result.get(turn)).toMatch(/first.*second.*third/s);
      expect(result.get(turn)).not.toMatch(/primary|other|old|theme/);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "suggestion-pages-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

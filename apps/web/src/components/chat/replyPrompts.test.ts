/** The label on a send button is the entire outgoing message. */
import { describe, expect, it } from "vite-plus/test";
import { replyPrompts } from "@threadlines/shared/replyPrompts";

describe("reply prompts", () => {
  it("can offer shortcuts for unmodified old replies", () => {
    expect(replyPrompts("An ordinary answer.", false)).toEqual({
      send: ["Show my plan", "Summarize this chat"],
      draft: [],
    });
    expect(replyPrompts("Reviewed.", true).send).toEqual(["Show my plan", "Check PR status"]);
  });

  it("only directly sends host phrases, including when a provider suggests them", () => {
    expect(
      replyPrompts(
        "Done.\r\n\r\n```threadlines-prompts\r\nWhat's left?\r\nCompare the two reports\r\n```\r\n",
        false,
      ),
    ).toEqual({
      body: "Done.",
      send: ["What's left?"],
      draft: ["Compare the two reports"],
    });
    expect(
      replyPrompts(
        "Done.\n\n```threadlines-prompts\nShow my plan and publish it\nCheck PR status\n```",
        false,
      ),
    ).toMatchObject({
      send: [],
      draft: ["Show my plan and publish it", "Check PR status"],
    });
  });

  it("keeps near matches editable instead of sending them", () => {
    const lines = ["show my plan", "What’s left?", "Summarize  this chat"];
    const answer = "Done.\n\n```threadlines-prompts\n" + lines.join("\n") + "\n```";
    expect(replyPrompts(answer, false)).toEqual({ body: "Done.", send: [], draft: lines });
  });

  it.each([
    "",
    "One\u034fTwo",
    "One\nTwo\nThree\nFour",
    "One\nOne",
    "one\u202e two",
    "one\u200b two",
    "/run",
    "a".repeat(81),
    "<button>Hi</button>",
    "Show my plan\t",
    "Click [here](https://example.com)",
    "Run\n\nGo",
  ])("leaves malformed or ambiguous example %j as text", (line) => {
    expect(
      replyPrompts("Done.\n\n```threadlines-prompts\n" + line + "\n```", false),
    ).not.toHaveProperty("body");
  });
  it.each(["Here is an example:\n", "> ", "   ", "```md\n\n"])(
    "never consumes quoted or embedded samples: %j",
    (prefix) => {
      expect(
        replyPrompts(prefix + "```threadlines-prompts\nWhat's left?\n```", false),
      ).not.toHaveProperty("body");
    },
  );
  it("does not swallow trailing text", () => {
    expect(
      replyPrompts("Done.\n\n```threadlines-prompts\nWhat's left?\n```\nFollow-up.", false),
    ).not.toHaveProperty("body");
  });

  it("keeps code examples above the suggestions and rejects duplicate blocks", () => {
    const body = "A sample\n\n```txt\nexample\n```";
    const block = "\n\n```threadlines-prompts\nShow my plan\nExplain the example\n```";
    expect(replyPrompts(body + block, false)).toEqual({
      body,
      send: ["Show my plan"],
      draft: ["Explain the example"],
    });
    expect(replyPrompts(body + block + block, false)).not.toHaveProperty("body");
  });
});

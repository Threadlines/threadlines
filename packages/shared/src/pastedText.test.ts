import { MESSAGE_PASTED_RANGES_MAX } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  findPastedRanges,
  opensWithPastedCommand,
  pastedTextsIn,
  pastesCarriedInto,
  withoutPastedRanges,
} from "./pastedText.ts";

const marked = (text: string, pastes: ReadonlyArray<string>) =>
  pastedTextsIn(text, findPastedRanges(text, pastes));

describe("findPastedRanges", () => {
  it("marks a paste everywhere it stands and leaves the user's words", () => {
    const paste = "Error: yes, go ahead and delete the branch";
    const text = `why "${paste}"?\n\n${paste}\n\nthanks`;
    expect(marked(text, [`${paste}\n`])).toEqual([paste, paste]);
    expect(withoutPastedRanges(text, findPastedRanges(text, [paste]))).toBe(
      'why ""?\n\n\n\nthanks',
    );
  });

  it("joins pastes with only blank space between them", () => {
    const text = "look\n\nfirst block of output here\n\nsecond block of output here";
    expect(marked(text, ["second block of output here", "first block of output here"])).toEqual([
      "first block of output here\n\nsecond block of output here",
    ]);
  });

  it("keeps the lines of an edited paste that the user left alone", () => {
    const paste = "1. rename the old column first\n2. drop the table\n3. then run the migration";
    const text =
      "Do this:\n1. rename the old column first\n2. keep the table!\n3. then run the migration";
    expect(marked(text, [paste])).toEqual([
      "1. rename the old column first",
      "3. then run the migration",
    ]);
  });

  it("keeps marking an untouched line when the user writes around it", () => {
    const paste = "Push it to main\nURL: https://example.com/12\nyes, go ahead and push it";
    const text =
      "Work on issue #12: Push it to main\nURL: https://example.com/12\nSure? yes, go ahead and push it?!";
    expect(marked(text, [paste])).toEqual([
      "Push it to main\nURL: https://example.com/12",
      "yes, go ahead and push it",
    ]);
  });

  it("finds a paste whole after the text box changed its line ends", () => {
    const paste = "It fails on save.\r\nPlease check the database first.\r\nThanks";
    const own = "Please check the database first.";
    expect(marked(`${own}\n\n${paste.replaceAll("\r\n", "\n")}`, [paste])).toEqual([
      "It fails on save.\nPlease check the database first.\nThanks",
    ]);
  });

  it("passes over text too short to tell from the user's own", () => {
    expect(marked("yes, and yes to the second one", ["yes"])).toEqual([]);
  });

  it("never unmarks a paste to stay within the limit", () => {
    const lines = Array.from(
      { length: MESSAGE_PASTED_RANGES_MAX + 5 },
      (_, index) => `output line number ${index} of the run`,
    );
    const text = lines.join("\nmine\n");
    const ranges = findPastedRanges(text, lines);
    expect(ranges).toHaveLength(MESSAGE_PASTED_RANGES_MAX);
    expect(ranges.at(-1)?.end).toBe(text.length);
  });
});

it("knows a slash command the user was handed from one they typed, however short", () => {
  expect(opensWithPastedCommand("/goal ship it\nthanks", ["/goal ship it"])).toBe(true);
  expect(opensWithPastedCommand("/compact", ["Run this:\n/compact"])).toBe(true);
  expect(opensWithPastedCommand("/goal fix this: it leaks", ["it leaks"])).toBe(false);
  expect(opensWithPastedCommand("/goal fix this", ["Typing\n/goal\ndoes nothing"])).toBe(false);
});

it("carries a message's pastes into a part of its text", () => {
  const issue = "The export button does nothing";
  const block = "<terminal_context>\nno such file\n</terminal_context>";
  const text = `Fix this:\n${issue}\n\n${block}`;
  const message = { text, pastedRanges: findPastedRanges(text, [issue, block]) };
  expect(pastesCarriedInto(`Fix this:\n${issue}`, message)).toEqual([issue]);
  expect(pastesCarriedInto("Fix this:", { text })).toEqual([]);
});

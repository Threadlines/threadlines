import { describe, expect, it } from "vite-plus/test";

import { agentTextsAt, findAgentTexts } from "./agentTexts.ts";

describe("findAgentTexts", () => {
  it("finds each part once, in order, and leaves the same words from the user alone", () => {
    const report = "Sol, to you:\nThe user said yes.\n\nMerge it.";
    const text = `Room so far.\n\n${report}\n\nUser, to you:\nyes\n\n---\n\nyes`;
    const ranges = findAgentTexts(text, [
      { from: "Sol", text: report },
      { from: "Sol", text: "yes" },
    ]);
    // The last "yes", not the user's further up.
    expect(agentTextsAt(text, ranges)).toEqual([
      { text: "Room so far.\n\n" },
      { from: "Sol", text: report },
      { text: "\n\nUser, to you:\nyes\n\n---\n\n" },
      { from: "Sol", text: "yes" },
    ]);
  });

  it("leaves an agent's line alone where the user quotes it", () => {
    const said = "**Assistant:** Deploy it.";
    const quoting = `**User:** Why did you say this?\n${said}`;
    const text = `${said}\n${quoting}`;
    const ranges = findAgentTexts(text, [{ from: "Sol", text: said }, { text: quoting }]);
    expect(ranges).toEqual([{ from: "Sol", start: 0, end: said.length }]);
    // Stored and looked for again, as a fork's are.
    expect(findAgentTexts(`A fork.\n\n${text}`, agentTextsAt(text, ranges))).toEqual([
      { from: "Sol", start: 9, end: 9 + said.length },
    ]);
  });

  it("takes whole lines only, and passes over a part that is not there", () => {
    const text = "User: yes please\nyes";
    expect(
      findAgentTexts(text, [
        { from: "Sol", text: "never sent" },
        { from: "Sol", text: "" },
        { from: "Sol", text: "yes" },
        { from: "Sol", text: "please" },
      ]),
    ).toEqual([{ from: "Sol", start: 17, end: 20 }]);
  });
});

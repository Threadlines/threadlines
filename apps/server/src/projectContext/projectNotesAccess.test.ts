import { describe, expect, it } from "vitest";

import {
  PROJECT_NOTE_WRITE_INSTRUCTION,
  PROJECT_NOTES_SUMMARIES_MAX_CHARS,
  projectNotesText,
  withoutProjectNoteWriteInstruction,
} from "./projectNotesAccess.ts";

const note = (index: number) => ({
  title: `Note ${index} about a flaky test`,
  summary: `Summary ${index} ${"x".repeat(150)}`,
});
const short = [note(1), note(2)];
const long = Array.from({ length: 40 }, (_, index) => note(index + 1));

describe("projectNotesText", () => {
  it("lists a few notes with their summaries", () => {
    const text = projectNotesText({ notes: short, mode: "ask" })!;
    expect(text).toContain(`- ${short[0]!.title}: ${short[0]!.summary}`);
    expect(text).toContain("project_note_read");
    expect(text.endsWith(PROJECT_NOTE_WRITE_INSTRUCTION)).toBe(true);
  });

  it("lists many notes by title, every one of them", () => {
    const text = projectNotesText({ notes: long, mode: "ask" })!;
    for (const { title } of long) expect(text.split("\n")).toContain(`- ${title}`);
    expect(text).not.toContain("Summary 1 ");
    expect(text).toContain("project_note_read");
    expect(text.length).toBeLessThan(PROJECT_NOTES_SUMMARIES_MAX_CHARS);
  });

  it("keeps the summaries for an agent that cannot read a note", () => {
    const text = projectNotesText({ notes: long, mode: "ask", canUseNoteTools: false })!;
    expect(text).toContain(`- ${long[39]!.title}: ${long[39]!.summary}`);
    expect(text).not.toContain("project_note_");
  });

  it("names no note tool once an agent turns out to lack them", () => {
    for (const notes of [short, long]) {
      const text = withoutProjectNoteWriteInstruction(projectNotesText({ notes, mode: "ask" }))!;
      expect(text).toContain(`- ${notes[0]!.title}`);
      expect(text).not.toContain("project_note_");
    }
  });
});

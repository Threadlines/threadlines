import "../../index.css";

import { MessageId, ThreadId } from "@threadlines/contracts";
import type { ReactElement } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { PickedElementContextDraft } from "~/lib/pickedElementContext";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { PictureMarkup } from "../markup/PictureMarkup";
import { ComposerPendingDrawingContexts } from "./ComposerPendingDrawingContexts";
import { ComposerPendingPickedElementContexts } from "./ComposerPendingPickedElementContexts";
import { ComposerPendingTranscriptHighlightContexts } from "./ComposerPendingTranscriptHighlightContexts";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const draft = { threadId: ThreadId.make("thread-notes"), createdAt: "2026-12-30T10:00:00.000Z" };
const element = (id: string, groupId?: string): PickedElementContextDraft => ({
  ...draft,
  id,
  ...(groupId === undefined ? {} : { groupId }),
  note: null,
  styleChanges: [],
  tagName: "button",
  role: "button",
  name: "Save",
  selector: `#${id}`,
  text: "Save",
  width: 80,
  height: 24,
  url: "http://localhost/",
});

type Save = (...args: ReadonlyArray<unknown>) => void;
const BOXES: ReadonlyArray<{
  readonly box: string;
  readonly chip?: RegExp;
  readonly view: (save: Save) => ReactElement;
}> = [
  {
    box: "a drawing",
    chip: /^Open Drawing/,
    view: (save) => (
      <ComposerPendingDrawingContexts
        contexts={[
          { ...draft, id: "d1", note: null, imageDataUrl: PIXEL, url: "http://x/", elements: [] },
        ]}
        onRemove={vi.fn()}
        onUpdateNote={save}
      />
    ),
  },
  {
    box: "a picked element",
    chip: /^Edit note on/,
    view: (save) => (
      <ComposerPendingPickedElementContexts
        contexts={[element("one")]}
        onRemove={vi.fn()}
        onUpdateNote={save}
      />
    ),
  },
  {
    box: "elements picked together",
    chip: /^Edit note on 2 elements/,
    view: (save) => (
      <ComposerPendingPickedElementContexts
        contexts={[element("one", "group"), element("two", "group")]}
        onRemove={vi.fn()}
        onUpdateNote={save}
      />
    ),
  },
  {
    box: "highlighted text",
    chip: /^Edit note on highlighted/,
    view: (save) => (
      <ComposerPendingTranscriptHighlightContexts
        contexts={[
          {
            ...draft,
            id: "h1",
            sourceMessageId: MessageId.make("message-1"),
            sourceRole: "assistant",
            selectedText: "The build passed.",
            note: "",
          },
        ]}
        onRemove={vi.fn()}
        onUpdateNote={save}
      />
    ),
  },
  {
    box: "a marked-up picture",
    view: (save) => (
      <PictureMarkup
        picture={{ src: PIXEL, width: 1, height: 1 }}
        name="Mark up"
        alt="Picture"
        onCancel={vi.fn()}
        onAttach={async (drawing) => save(drawing)}
        testId="markup"
      />
    ),
  },
];

describe("note boxes", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it.each(BOXES)(
    "keeps a note on $box open while Enter picks a word in an input method",
    async ({ chip, view }) => {
      const save = vi.fn();
      await render(view(save));
      if (chip) await page.getByRole("button", { name: chip }).click();
      const note = page.getByRole("textbox");
      await note.fill("にほん");
      // Chrome reports the composition; Safari ends it first and leaves only the key code.
      for (const isComposing of [true, false]) {
        note.element().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            isComposing,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      await userEvent.keyboard("ご");
      await expect.element(note).toHaveValue("にほんご");
      expect(save).not.toHaveBeenCalled();

      await userEvent.keyboard("{Enter}");
      await expect
        .poll(() => save.mock.calls.flat())
        .toContainEqual(chip ? "にほんご" : expect.objectContaining({ note: "にほんご" }));
    },
  );
});

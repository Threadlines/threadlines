import "../../index.css";

import { useState } from "react";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { PromptStashEntry } from "../../promptStashStore";
import { clearAttachmentBlobsForTest } from "../../lib/attachmentBlobStore";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { resetTestPage } from "../../lib/testPage.browser-harness";

function makeEntry(input: { id: string; prompt: string }): PromptStashEntry {
  return {
    id: input.id,
    createdAt: new Date().toISOString(),
    prompt: input.prompt,
    attachments: [],
    droppedAttachmentNames: [],
  };
}

function renderAddMenu(props: {
  entries: ReadonlyArray<PromptStashEntry>;
  canStash: boolean;
  onRestore?: (entry: PromptStashEntry) => void;
  onDelete?: (entry: PromptStashEntry) => void;
}) {
  function Harness() {
    const [open, setOpen] = useState(false);
    const [stashListOpen, setStashListOpen] = useState(false);
    return (
      <ComposerAddMenu
        isMobileViewport={false}
        disabled={false}
        disabledReason={null}
        canReferenceProjectFiles={true}
        onAttachFiles={vi.fn()}
        onAddPhotos={vi.fn()}
        onTakePhoto={vi.fn()}
        onReferenceProjectFile={vi.fn()}
        stash={{
          entries: props.entries,
          canStash: props.canStash,
          stashShortcutLabel: "⌘S",
          onStash: vi.fn(),
          onRestore: props.onRestore ?? vi.fn(),
          onDelete: props.onDelete ?? vi.fn(),
        }}
        open={open}
        onOpenChange={setOpen}
        stashListOpen={stashListOpen}
        onStashListOpenChange={setStashListOpen}
      />
    );
  }
  return render(<Harness />);
}

describe("ComposerAddMenu", () => {
  afterEach(async () => {
    await clearAttachmentBlobsForTest();
    await resetTestPage();
  });

  it("deletes an entry only after confirmation, and offers no stash action on an empty composer", async () => {
    const onRestore = vi.fn();
    const onDelete = vi.fn();
    const screen = await renderAddMenu({
      entries: [makeEntry({ id: "only", prompt: "ship the fix" })],
      canStash: false,
      onRestore,
      onDelete,
    });

    await page.getByRole("button", { name: "Add to message" }).click();
    // Nothing typed, so there is nothing to stash.
    expect(page.getByRole("menuitem", { name: /Stash this prompt/ }).query()).toBeNull();
    await page.getByRole("menuitem", { name: /Stashed prompts/ }).click();

    // The X on the row asks first; a stray click must not lose the prompt.
    await page.getByRole("button", { name: /Delete stashed prompt/ }).click();
    expect(onDelete).not.toHaveBeenCalled();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    // The menu stayed open behind the dialog, so the same row is still there.
    await page.getByRole("button", { name: /Delete stashed prompt/ }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0]?.[0]?.id).toBe("only");
    // The delete must not double as an activation of the row it sits in.
    expect(onRestore).not.toHaveBeenCalled();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await screen.unmount();
  });
});

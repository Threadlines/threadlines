/** The bodies of a picture's dialogs (PictureDialogs.tsx). */
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { useNavigate } from "@tanstack/react-router";
import { MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useInboxThreads } from "../../hooks/useInboxThreads";
import { loadPictureFile, type Picture } from "../../lib/pictureDrag";
import { useServerKeybindings } from "../../rpc/serverState";
import { selectProjectsAcrossEnvironments, useStore } from "../../store";
import { buildThreadRouteParams } from "../../threadRoutes";
import { buildThreadActionItems, ITEM_ICON_CLASS } from "../CommandPalette.logic";
import { CommandPaletteResults } from "../CommandPaletteResults";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandPanel,
  CommandTitle,
} from "../ui/command";
import { failureNotice, toastManager } from "../ui/toast";
import {
  closePictureDialog,
  type PictureDialogRequest,
  type PictureRemoval,
} from "./PictureDialogs";
import { addFilesToThreadDraft, announceAddedToDraft } from "./threadDraftFiles";

export default function PictureDialogsContent({
  request,
}: {
  readonly request: PictureDialogRequest;
}) {
  return request.kind === "share" ? (
    <SharePictureDialog picture={request.picture} fromThreadKey={request.fromThreadKey} />
  ) : (
    <RemovePictureDialog removal={request.removal} />
  );
}

/** Where a phone has no drag: the open threads, on every computer, to add the picture to. */
function SharePictureDialog({
  picture,
  fromThreadKey,
}: {
  readonly picture: Picture;
  readonly fromThreadKey: string | null;
}) {
  const [query, setQuery] = useState("");
  const navigate = useNavigate();
  const keybindings = useServerKeybindings();
  const projects = selectProjectsAcrossEnvironments(useStore());
  const { entries, generalChatEntries } = useInboxThreads();
  const threads = [...entries.filter(({ isDone }) => !isDone), ...generalChatEntries];
  const words = query.toLowerCase().trim().split(/\s+/);
  const items = buildThreadActionItems({
    threads: threads.flatMap(({ thread, threadKey }) =>
      threadKey === fromThreadKey ? [] : [thread],
    ),
    projectTitleById: new Map(projects.map((project) => [project.id, project.name])),
    icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
    runThread: async ({ environmentId, id }) => {
      const threadRef = scopeThreadRef(environmentId, id);
      const title =
        threads.find(({ threadKey }) => threadKey === scopedThreadKey(threadRef))?.thread.title ??
        "the thread";
      closePictureDialog();
      try {
        if (!(await addFilesToThreadDraft(threadRef, [await loadPictureFile(picture)]))) return;
        announceAddedToDraft(title, () => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
        });
      } catch (error) {
        toastManager.add(failureNotice({ title: "Couldn't read the picture", error }));
      }
    },
  }).filter((item) => {
    const label = item.searchTerms.join(" ").toLowerCase();
    return words.every((word) => label.includes(word));
  });
  return (
    <CommandDialog open onOpenChange={(open) => !open && closePictureDialog()}>
      <CommandDialogPopup
        aria-label="Add to the draft in"
        data-testid="picture-share-dialog"
        finalFocus={false}
        onBackdropPointerDown={closePictureDialog}
      >
        <Command mode="none" value={query} onValueChange={setQuery}>
          <CommandTitle title="Add to the draft in" step={picture.name} />
          <CommandInput aria-label="Search threads" placeholder="Search threads" />
          <CommandPanel className="max-h-[min(480px,55vh)]">
            <CommandPaletteResults
              groups={
                items.length === 0 ? [] : [{ value: "threads", label: "Open threads", items }]
              }
              emptyStateMessage={query.trim() ? "No matching threads." : "No other open threads."}
              keybindings={keybindings}
              query={query}
              onExecuteItem={(item) => {
                if (item.kind === "action") void item.run();
              }}
            />
          </CommandPanel>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function RemovePictureDialog({ removal }: { readonly removal: PictureRemoval }) {
  const [removing, setRemoving] = useState(false);
  return (
    <AlertDialog open onOpenChange={(open) => !open && closePictureDialog()}>
      <AlertDialogPopup className="max-w-md" data-testid="picture-remove-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this picture?</AlertDialogTitle>
          <AlertDialogDescription>
            It goes from this chat. {removal.seenBy} {removal.severalAgents ? "have" : "has"}{" "}
            already seen it and {removal.severalAgents ? "keep" : "keeps"} it in{" "}
            {removal.severalAgents ? "their" : "its"} own history. Copies in other threads stay.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant="destructive"
            disabled={removing}
            onClick={() => {
              setRemoving(true);
              void removal
                .remove()
                .catch((error: unknown) => {
                  toastManager.add(failureNotice({ title: "Couldn't remove the picture", error }));
                })
                .finally(closePictureDialog);
            }}
          >
            Remove
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

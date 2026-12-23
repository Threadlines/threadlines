/** The body of a thread's rename dialog (ThreadRenameDialog.tsx). */
import { readEnvironmentApi } from "../environmentApi";
import { newCommandId } from "../lib/utils";
import { RenameDialogForm } from "./RenameDialogForm";
import { closeThreadRenameDialog, type ThreadRenameDialogRequest } from "./ThreadRenameDialog";

export function ThreadRenameDialogContent({
  request,
}: {
  readonly request: ThreadRenameDialogRequest;
}) {
  return (
    <RenameDialogForm
      title="Rename thread"
      inputLabel="Thread name"
      initialValue={request.title}
      failure="The thread couldn't be renamed."
      testId="thread-rename"
      onClose={() => closeThreadRenameDialog()}
      onSave={async (title) => {
        const api = readEnvironmentApi(request.threadRef.environmentId);
        if (!api) throw new Error("This thread's computer isn't connected.");
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: request.threadRef.threadId,
          title,
        });
        // A save that lands after the dialog moved on to another thread
        // leaves that one open.
        closeThreadRenameDialog(request.id);
      }}
    />
  );
}

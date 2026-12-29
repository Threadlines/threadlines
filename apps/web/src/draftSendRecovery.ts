import { useComposerDraftStore } from "./composerDraftStore";

type Recovery = typeof import("./draftSend");
let loading: Promise<Recovery> | undefined;

// Register on one promise so snapshots and later acceptances run in arrival order.
export function withDraftSends(run: (recovery: Recovery) => void) {
  if (
    !Object.values(useComposerDraftStore.getState().draftsByThreadKey).some((draft) => draft.send)
  )
    return;
  loading ??= import("./draftSend");
  void loading.then(run, () => {
    // Leave the draft alone and retry on the next snapshot.
    loading = undefined;
  });
}

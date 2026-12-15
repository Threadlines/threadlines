import { scopedThreadKey } from "@threadlines/client-runtime";
import type {
  ApprovalRequestId,
  ChoiceDraftAnswer,
  ChoiceDraftSnapshot,
  EnvironmentApi,
  ScopedThreadRef,
} from "@threadlines/contracts";
import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";

import { readEnvironmentApi, useEnvironmentApiAvailable } from "../environmentApi";
import { useConnectedComputerCapability } from "../environments/computerCapabilities";
import type { PendingUserInput } from "../sessionShellLogic";

interface Edit {
  answer: ChoiceDraftAnswer;
  timer?: number;
  revision?: "sent" | number;
}

function draftKey(threadKey: string | null, input: PendingUserInput | null) {
  return JSON.stringify([threadKey, input?.requestId, input?.createdAt, input?.isChoice]);
}

// Each question keeps its local edit until the stream has caught up with the
// write. Other questions can pick up changes from a second device meanwhile.
function createDraft(threadKey: string | null) {
  let snapshot: ChoiceDraftSnapshot | undefined;
  let view = { answers: {} as Record<string, ChoiceDraftAnswer>, questionIndex: 0 };
  let notify: (() => void) | undefined;
  let write: ((id: string, answer: ChoiceDraftAnswer) => Promise<number | null>) | undefined;
  const edits = new Map<string, Edit>();
  const writing = new Set<string>();

  function publish() {
    const local: [string, ChoiceDraftAnswer][] = [];
    for (const [id, edit] of edits) {
      if (snapshot && typeof edit.revision === "number" && edit.revision <= snapshot.revision) {
        edits.delete(id);
      } else {
        local.push([id, edit.answer]);
      }
    }
    const answers = { ...(snapshot?.answers ?? view.answers), ...Object.fromEntries(local) };
    view = { ...view, answers };
    notify?.();
  }

  async function flush(id: string, save = write) {
    const edit = edits.get(id);
    if (!save || !edit || writing.has(id)) return;
    if (edit.timer !== undefined || edit.revision !== undefined) return;
    // A lost acknowledgement doesn't mean the host missed the write. Replaying
    // it on reconnect could overwrite a newer answer from another device.
    edit.revision = "sent";
    const previous = snapshot?.revision;
    writing.add(id);
    const revision = await save(id, edit.answer).catch(() => null);
    writing.delete(id);
    if (edits.get(id) !== edit) {
      // Finish a queued edit even if the user switched threads during the write.
      void flush(id, write ?? save);
    } else {
      // On failure keep the edit visible until a fresh snapshot arrives.
      // If we had none, the first snapshot (even revision zero) is fresh.
      edit.revision = revision ?? (previous === undefined ? 0 : previous + 1);
      if (snapshot && snapshot.revision >= edit.revision) publish();
    }
  }

  return {
    threadKey,
    getSnapshot: () => view,
    subscribe(listener: () => void) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
    setQuestionIndex(questionIndex: number) {
      view = { ...view, questionIndex };
      notify?.();
    },
    editAnswer(
      id: string,
      update: (previous: ChoiceDraftAnswer | undefined) => ChoiceDraftAnswer,
      typing = false,
    ) {
      window.clearTimeout(edits.get(id)?.timer);
      const edit: Edit = { answer: update(view.answers[id]) };
      edits.set(id, edit);
      publish();
      if (typing && write) {
        edit.timer = window.setTimeout(() => {
          delete edit.timer;
          void flush(id);
        }, 200);
      } else {
        void flush(id);
      }
    },
    discard() {
      for (const edit of edits.values()) window.clearTimeout(edit.timer);
      edits.clear();
    },
    connect(
      api: EnvironmentApi["orchestration"],
      thread: ScopedThreadRef,
      requestId: ApprovalRequestId,
    ) {
      const target = { threadId: thread.threadId, requestId };
      const save = (questionId: string, answer: ChoiceDraftAnswer) =>
        api.setChoiceDraft({ ...target, questionId, answer });
      write = save;
      // A restarted host can start over at revision zero. Keep only unsent edits.
      const reset = () => {
        if (write !== save) return;
        snapshot = undefined;
        for (const [id, edit] of edits) {
          if (edit.revision !== undefined) edits.delete(id);
        }
      };
      reset();
      const stop = api.subscribeChoiceDraft(
        target,
        (next) => {
          if (write !== save || (snapshot && next.revision <= snapshot.revision)) return;
          const first = !snapshot;
          snapshot = next;
          publish();
          if (first) {
            for (const id of edits.keys()) void flush(id);
          }
        },
        { onResubscribe: reset },
      );
      return () => {
        stop();
        for (const [id, edit] of edits) {
          if (edit.timer === undefined) continue;
          window.clearTimeout(edit.timer);
          delete edit.timer;
          void flush(id);
        }
        write = undefined;
      };
    },
  };
}

export function usePendingUserInputDraft(
  thread: ScopedThreadRef | null,
  input: PendingUserInput | null,
  pending: readonly PendingUserInput[],
) {
  const threadKey = thread && scopedThreadKey(thread);
  const requestId = input?.requestId;
  const key = draftKey(threadKey, input);
  const [cards] = useState(() => new Map<string, ReturnType<typeof createDraft>>());
  const draft = useMemo(() => cards.get(key) ?? createDraft(threadKey), [cards, key, threadKey]);
  useLayoutEffect(() => {
    if (requestId) cards.set(key, draft);
    for (const [id, card] of cards) {
      if (card.threadKey !== threadKey) continue;
      if (pending.some((p) => id === draftKey(threadKey, p))) continue;
      card.discard();
      cards.delete(id);
    }
  }, [cards, draft, key, pending, requestId, threadKey]);

  const environmentId = input?.isChoice ? (thread?.environmentId ?? null) : null;
  const supported = useConnectedComputerCapability(environmentId, "choiceDrafts");
  const available = useEnvironmentApiAvailable(environmentId);
  useEffect(() => {
    if (!thread || !requestId || !supported || !available) return;
    const api = readEnvironmentApi(thread.environmentId);
    if (api) return draft.connect(api.orchestration, thread, requestId);
  }, [available, draft, requestId, supported, thread]);

  const view = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  return { ...view, editAnswer: draft.editAnswer, setQuestionIndex: draft.setQuestionIndex };
}

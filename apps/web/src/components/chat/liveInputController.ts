/** One live question shared by its native page and composer, independent of either view. */
import { mergeThreadInputChoices, sameThreadInputValue as sameValue } from "@threadlines/contracts";
import type {
  SubmitThreadInput,
  CommandId,
  ThreadInputDraft,
  ThreadInputField,
  ThreadInputKey,
  ThreadInputSnapshot,
  ThreadInputValue,
  UserInputQuestion,
} from "@threadlines/contracts";

import { newCommandId } from "~/lib/utils";
import { resolvePendingUserInputAnswer } from "~/pendingUserInput";
import type { WsRpcClient } from "~/rpc/wsRpcClient";

/** A newer keystroke can replace value while the previous write is still outstanding. */
interface LocalEdit {
  readonly value: ThreadInputValue;
  readonly baseRevision: number;
  /** Null after losing a receipt. Reconnecting never replays a write. */
  readonly writing: ThreadInputField | null;
  /** An interrupted write may still echo after the user typed more. */
  readonly awaitingEcho?: ThreadInputValue;
}

/** Keep just enough to repeat the identical command after losing its receipt. */
interface Attempt {
  readonly state: "sending" | "accepted" | "uncertain";
  readonly action: "send" | "dismiss";
  readonly revision: number;
  readonly commandId: CommandId;
  readonly createdAt: string;
}

/** An activation must still refer to this exact view when the button is released. */
export interface LiveInputView {
  readonly remote: ThreadInputSnapshot | { state: "connecting" | "offline" };
  readonly local: ReadonlyMap<string, LocalEdit>;
  readonly attempt: Attempt | null;
  readonly notice: string | null;
}

/** Only complete host-confirmed answers can leave the editor. */
export function liveInputAnswers(questions: readonly UserInputQuestion[], draft: ThreadInputDraft) {
  if (draft.superseded || draft.moveQueued) return null;
  if (questions.length === 0 || questions.length !== draft.fields.length) return null;
  const answers = new Map<string, string | string[]>();
  for (const question of questions) {
    const value = draft.fields.find((field) => field.questionId === question.id)?.value;
    if (!value || answers.has(question.id)) return null;
    if (
      "choices" in value &&
      ((!question.multiSelect && value.choices.length !== 1) ||
        value.choices.some((choice) => !question.options.some(({ label }) => label === choice)) ||
        new Set(value.choices).size !== value.choices.length)
    )
      return null;
    const answer = resolvePendingUserInputAnswer(
      question,
      "text" in value ? { customAnswer: value.text } : { selectedOptionLabels: [...value.choices] },
    );
    if (!answer) return null;
    answers.set(question.id, Array.isArray(answer) && answer.length === 1 ? answer[0]! : answer);
  }
  return Object.fromEntries(answers);
}

/** Closing is still available when a newer page replaced this one. */
export function responsePending(view: LiveInputView): boolean {
  return (
    view.remote.state !== "open" ||
    view.remote.draft.sending ||
    view.attempt?.state === "sending" ||
    view.attempt?.state === "accepted"
  );
}

const EDIT_SUPERSEDED = "Another edit arrived first. You can edit the saved answer again.";

/** Preserve later typing over a matching echo, but require an explicit retry. */
function interruptedEdit(edit: LocalEdit, latest?: ThreadInputField): LocalEdit {
  const { writing, value, baseRevision } = edit;
  if (!writing) return edit;
  if (latest && latest.revision > baseRevision && sameValue(latest.value, writing.value)) {
    return { value, baseRevision: latest.revision, writing: null };
  }
  return {
    value,
    baseRevision,
    writing: null,
    ...(!sameValue(value, writing.value)
      ? { awaitingEcho: writing.value }
      : edit.awaitingEcho
        ? { awaitingEcho: edit.awaitingEcho }
        : {}),
  };
}

/** The synchronous view also guards events delivered before React can paint an update. */
export class LiveInputController {
  private readonly listeners = new Set<() => void>();
  private accessId: string | null = null;
  private view: LiveInputView = {
    remote: { state: "connecting" },
    local: new Map(),
    attempt: null,
    notice: null,
  };

  constructor(
    private readonly key: ThreadInputKey,
    private readonly edit: WsRpcClient["threadInput"]["edit"],
    private readonly respond: (command: SubmitThreadInput) => Promise<unknown>,
  ) {}

  readonly read = () => this.view;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(change: Partial<LiveInputView>) {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Forget the shared snapshot immediately. Keep only unconfirmed local work in memory. */
  pause(state: "offline" | "connecting") {
    const { attempt, local, remote } = this.view;
    const fields = remote.state === "open" ? remote.draft.fields : [];
    this.update({
      remote: { state },
      local: new Map(
        Array.from(local, ([id, edit]) => [
          id,
          interruptedEdit(
            edit,
            fields.find((field) => field.questionId === id),
          ),
        ]),
      ),
      attempt: attempt?.state === "sending" ? { ...attempt, state: "uncertain" } : attempt,
      notice: null,
    });
  }

  /** Prefer the stream to a delayed RPC result at the same revision. */
  receive(remote: ThreadInputSnapshot, fromWrite = false) {
    if (remote.state !== "open") {
      this.accessId = null;
      this.update({ remote, local: new Map(), attempt: null, notice: null });
      return;
    }
    const draft = remote.draft;
    if (this.accessId !== draft.accessId) {
      this.accessId = draft.accessId;
      this.update({ remote, local: new Map(), attempt: null, notice: null });
      return;
    }
    const current = this.view.remote.state === "open" ? this.view.remote.draft : null;
    if (
      current &&
      (draft.revision < current.revision ||
        (draft.revision === current.revision &&
          (fromWrite ||
            (current.sending === draft.sending &&
              current.superseded === draft.superseded &&
              current.moveQueued === draft.moveQueued))))
    )
      return;

    const local = new Map(this.view.local);
    let { attempt, notice } = this.view;
    for (const field of draft.fields) {
      const edit = local.get(field.questionId);
      if (!edit) continue;
      // A delayed write can land after a retry started against the unchanged base.
      // Keep any later input local until the host confirms what actually saved.
      if (
        edit.awaitingEcho &&
        field.revision === edit.baseRevision + 1 &&
        sameValue(edit.awaitingEcho, field.value)
      ) {
        if (sameValue(edit.value, field.value)) local.delete(field.questionId);
        else
          local.set(field.questionId, {
            value: edit.value,
            baseRevision: field.revision,
            writing: null,
          });
        continue;
      }
      if (field.revision === edit.baseRevision && (edit.writing || edit.awaitingEcho)) continue;
      // A matching stream echo can precede the receipt that releases queued typing.
      // Checkboxes can also receive one competing change and then the host's merge.
      if (
        edit.writing &&
        (sameValue(edit.writing.value, field.value) ||
          ("choices" in edit.writing.value &&
            "choices" in field.value &&
            field.revision <= edit.baseRevision + 2))
      )
        continue;
      if (sameValue(edit.value, field.value) || field.revision > edit.baseRevision) {
        local.delete(field.questionId);
        if (!sameValue(edit.value, field.value)) notice = EDIT_SUPERSEDED;
      }
    }
    if (attempt && !draft.sending && draft.revision > attempt.revision) {
      attempt = null;
      notice = "The answers changed or could not be sent. You can try again.";
    }
    this.update({ remote, local, attempt, notice });
  }

  private setLocal(id: string, edit: LocalEdit | null, notice: string | null = null) {
    const local = new Map(this.view.local);
    if (edit) local.set(id, edit);
    else local.delete(id);
    this.update({ local, attempt: null, notice });
  }

  /** Coalesce typing on one field without holding up any other field. */
  change(field: ThreadInputField, value: ThreadInputValue, atPress = this.view) {
    const { remote, local } = this.view;
    if (remote.state !== "open" || responsePending(this.view) || remote.draft.superseded) return;
    if (atPress.remote.state !== "open" || atPress.remote.draft.accessId !== remote.draft.accessId)
      return;
    const current = remote.draft.fields.find((other) => other.questionId === field.questionId);
    if (!current) return;
    const previous = local.get(field.questionId);
    if (previous?.writing) {
      this.setLocal(field.questionId, { ...previous, value });
    } else if (field.revision !== current.revision) {
      this.update({ notice: EDIT_SUPERSEDED });
    } else if (!sameValue(value, current.value) || previous) {
      // A queued undo can match the base before its earlier write reaches the host.
      void this.write(
        remote.draft.accessId,
        { ...current, value },
        previous?.awaitingEcho ?? previous?.value,
      );
    }
  }

  /** A deliberate retry is only valid against the original field version. */
  retry(atPress: LiveInputView, field: ThreadInputField) {
    const mine = this.view.local.get(field.questionId);
    if (atPress === this.view && mine && !mine.writing && mine.baseRevision === field.revision)
      this.change(field, mine.value, atPress);
  }

  private async write(accessId: string, field: ThreadInputField, awaitingEcho?: ThreadInputValue) {
    const id = field.questionId;
    this.setLocal(id, {
      value: field.value,
      baseRevision: field.revision,
      writing: field,
      // A retry of the same value still owns the receipt that flushes newer typing.
      ...(awaitingEcho && !sameValue(awaitingEcho, field.value) ? { awaitingEcho } : {}),
    });
    const result = await this.edit({ ...this.key, accessId, field }).catch(() => null);
    const mine = this.view.local.get(id);
    if (mine?.writing !== field) return;
    if (result) this.receive(result.current, true);
    const { remote } = this.view;
    if (remote.state !== "open" || this.view.local.get(id)?.writing !== field) return;
    const latest = remote.draft.fields.find((other) => other.questionId === id);
    const saved =
      result?.saved && result.current.state === "open"
        ? result.current.draft.fields.find((other) => other.questionId === id)
        : undefined;
    if (!result && latest && latest.revision === mine.baseRevision) {
      // Equality with the unchanged base is not a receipt for an in-flight undo.
      this.setLocal(id, interruptedEdit(mine, latest));
    } else if (latest && sameValue(mine.value, latest.value)) {
      this.setLocal(id, null, this.view.notice);
    } else if (latest && saved && !remote.draft.superseded && !remote.draft.sending) {
      if (saved.revision === latest.revision && sameValue(latest.value, field.value)) {
        void this.write(accessId, { ...latest, value: mine.value });
      } else if (
        "choices" in saved.value &&
        "choices" in latest.value &&
        "choices" in field.value &&
        "choices" in mine.value &&
        latest.revision <= saved.revision + 1
      ) {
        // Apply later toggles to the acknowledged selection, never to an unseen one.
        // The host can still merge a concurrent change against that exact revision.
        const value = {
          choices: mergeThreadInputChoices(
            field.value.choices,
            saved.value.choices,
            mine.value.choices,
          ),
        };
        if (sameValue(value, saved.value)) this.setLocal(id, null, this.view.notice);
        else void this.write(accessId, { ...saved, value });
      } else {
        this.setLocal(id, null, EDIT_SUPERSEDED);
      }
    } else if (!result && latest && sameValue(latest.value, field.value)) {
      this.setLocal(id, interruptedEdit(mine, latest));
    } else {
      this.setLocal(id, null, EDIT_SUPERSEDED);
    }
  }

  /** A required field can be cleared mid-press, disabling Send before a click arrives. */
  readonly changedDuringSend = (atPress: LiveInputView) => {
    const { remote } = this.view;
    if (
      atPress === this.view ||
      atPress.remote.state !== "open" ||
      remote.state !== "open" ||
      atPress.remote.draft.accessId !== remote.draft.accessId ||
      responsePending(this.view)
    )
      return;
    this.update({ notice: "The draft changed. Nothing was sent." });
  };

  /** Only the explicit Send and Close buttons call this method. */
  async submit(
    atPress: LiveInputView,
    questions: readonly UserInputQuestion[],
    action: Attempt["action"],
  ) {
    const { remote, local, attempt } = this.view;
    if (remote.state !== "open" || responsePending(this.view)) return;
    const { draft } = remote;
    if (atPress !== this.view) {
      if (action === "send") this.changedDuringSend(atPress);
      else this.update({ notice: "The draft changed. The question is still open." });
      return;
    }
    if (action === "send" && local.size) return;
    if (Array.from(local.values()).some((item) => item.writing)) return;
    const answers = action === "send" ? liveInputAnswers(questions, draft) : {};
    if (!answers) return;
    const sending: Attempt = {
      ...(attempt?.action === action && attempt.revision === draft.revision
        ? attempt
        : { commandId: newCommandId(), createdAt: new Date().toISOString() }),
      action,
      revision: draft.revision,
      state: "sending",
    };
    this.update({ attempt: sending, notice: null });
    try {
      await this.respond({
        ...this.key,
        type: "thread.user-input.respond",
        commandId: sending.commandId,
        createdAt: sending.createdAt,
        inputVersion: { accessId: draft.accessId, revision: draft.revision },
        answers,
        ...(action === "dismiss"
          ? {
              unanswered: Object.fromEntries(questions.map(({ id }) => [id, "dismissed" as const])),
            }
          : {}),
      });
      if (this.view.attempt === sending)
        this.update({ attempt: { ...sending, state: "accepted" } });
    } catch (error) {
      if (this.view.attempt !== sending) return;
      const refused =
        error instanceof Object &&
        "_tag" in error &&
        error._tag === "OrchestrationDispatchCommandError";
      this.update({
        attempt: refused ? null : { ...sending, state: "uncertain" },
        notice: refused ? "The request was declined. You can try again." : null,
      });
    }
  }
}

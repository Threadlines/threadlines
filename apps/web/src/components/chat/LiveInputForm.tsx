/** Native shared questions. The page itself never receives a draft or a submit capability. */
import {
  MAX_DRAFT_ANSWER_LENGTH,
  type AgentPageVersionId,
  type EnvironmentId,
  type ThreadId,
  type ThreadInputDraft,
  type ThreadInputField,
  type ThreadInputKey,
  type UserInputQuestion,
} from "@threadlines/contracts";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";

import { readEnvironmentConnection, subscribeEnvironmentConnections } from "~/environments/runtime";
import { cn } from "~/lib/utils";
import { togglePendingUserInputOptionSelection } from "~/pendingUserInput";
import type { PendingUserInput } from "~/session-logic";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { ComposerChoiceIndicator } from "./ComposerChoiceIndicator";
import {
  LiveInputController,
  liveInputAnswers,
  responsePending,
  type LiveInputView,
} from "./liveInputController";

interface LiveRequest {
  request: PendingUserInput;
  controller: LiveInputController;
}

const NO_LIVE_INPUTS = [] as const;
const LiveInputContext =
  createContext<readonly (LiveRequest & { scope: string })[]>(NO_LIVE_INPUTS);

// Store only interrupted work, in memory, for the most recently left questions.
// Never retain the shared snapshot. Returning requires a fresh grant.
const MAX_PAUSED_REQUESTS = 32;
const paused = new Map<
  string,
  {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    controller: LiveInputController;
  }
>();

/** Attach a single stream to the foreground thread, replacing it with its connection. */
function followInput(
  environmentId: EnvironmentId,
  key: ThreadInputKey,
  controller: LiveInputController,
) {
  let connection: ReturnType<typeof readEnvironmentConnection> | undefined;
  let stop: (() => void) | undefined;
  function sync() {
    const current =
      document.visibilityState === "visible" && navigator.onLine
        ? readEnvironmentConnection(environmentId)
        : null;
    if (connection === current) return;
    stop?.();
    stop = undefined;
    connection = current;
    controller.pause(current ? "connecting" : "offline");
    if (!current) return;
    let active = true;
    const unsubscribe = current.client.threadInput.subscribe(
      key,
      (snapshot) => {
        if (active) controller.receive(snapshot);
      },
      {
        onRetry: () => {
          if (active) controller.pause("offline");
        },
        onResubscribe: () => {
          if (active) controller.pause("connecting");
        },
      },
    );
    stop = () => {
      active = false;
      unsubscribe();
    };
  }
  const unwatch = subscribeEnvironmentConnections(sync);
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("offline", sync);
  window.addEventListener("online", sync);
  sync();
  return () => {
    unwatch();
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("offline", sync);
    window.removeEventListener("online", sync);
    stop?.();
    controller.pause("offline");
  };
}

/** Keep one subscription per request even when pages unmount or the queue changes order. */
function LiveInputStream({
  environmentId,
  threadId,
  requestId,
  scope,
  controller,
}: ThreadInputKey & {
  environmentId: EnvironmentId;
  scope: string;
  controller: LiveInputController;
}) {
  useLayoutEffect(() => {
    paused.delete(scope);
    const stop = followInput(environmentId, { threadId, requestId }, controller);
    return () => {
      stop();
      const { local, attempt } = controller.read();
      if (!local.size && !attempt) return;
      paused.set(scope, { environmentId, threadId, controller });
      if (paused.size > MAX_PAUSED_REQUESTS) paused.delete(paused.keys().next().value!);
    };
  }, [controller, environmentId, threadId, requestId, scope]);
  return null;
}

function createController(environmentId: EnvironmentId, key: ThreadInputKey) {
  function host() {
    const connection = readEnvironmentConnection(environmentId);
    if (!connection) throw new Error("Disconnected");
    return connection.client.threadInput;
  }
  return new LiveInputController(
    key,
    async (edit) => host().edit(edit),
    async (command) => host().submit(command),
  );
}

/** Share controllers between native editors without ever remounting the chat. */
export function LiveInputProvider({
  environmentId,
  threadId,
  requests,
  shown,
  detailLoaded,
  children,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  requests: readonly PendingUserInput[];
  shown: boolean;
  detailLoaded: boolean;
  children: ReactNode;
}) {
  const [controllers] = useState(() => new Map<string, LiveInputController>());
  const live = useMemo(
    () =>
      requests
        .filter((request) => request.liveInput)
        .map((request) => {
          const { requestId, createdAt } = request;
          const scope = JSON.stringify([environmentId, threadId, requestId, createdAt]);
          const controller =
            controllers.get(scope) ??
            paused.get(scope)?.controller ??
            createController(environmentId, { threadId, requestId });
          return { scope, request, controller };
        }),
    [controllers, environmentId, threadId, requests],
  );
  useLayoutEffect(() => {
    controllers.clear();
    for (const { scope, controller } of live) controllers.set(scope, controller);
    // A newly opened thread can be missing its activity list until detail arrives.
    if (!detailLoaded) return;
    for (const [scope, entry] of paused) {
      if (
        entry.environmentId === environmentId &&
        entry.threadId === threadId &&
        !controllers.has(scope)
      ) {
        paused.delete(scope);
      }
    }
  }, [controllers, detailLoaded, environmentId, threadId, live]);
  return (
    <LiveInputContext value={shown && live.length ? live : NO_LIVE_INPUTS}>
      {shown &&
        live.map(({ scope, controller, request }) => (
          <LiveInputStream
            key={scope}
            scope={scope}
            environmentId={environmentId}
            threadId={threadId}
            requestId={request.requestId}
            controller={controller}
          />
        ))}
      {children}
    </LiveInputContext>
  );
}

/** Space and pointer clicks activate on release. Never silently substitute a newer answer. */
function DraftActionButton({
  view,
  onActivate,
  onChangedWhileHeld,
  ...props
}: ComponentProps<typeof Button> & {
  view: LiveInputView;
  onActivate: (pressedView: LiveInputView) => void;
  onChangedWhileHeld?: (pressedView: LiveInputView) => void;
}) {
  const pressed = useRef<LiveInputView | "cancelled" | null>(null);
  useLayoutEffect(() => {
    const before = pressed.current;
    if (before && before !== "cancelled" && before !== view && onChangedWhileHeld) {
      pressed.current = "cancelled";
      onChangedWhileHeld(before);
    }
  }, [view, onChangedWhileHeld]);
  return (
    <Button
      {...props}
      type="button"
      onPointerDown={() => {
        pressed.current = view;
      }}
      onPointerCancel={() => {
        pressed.current = null;
      }}
      onPointerLeave={(event) => {
        if (event.buttons) pressed.current = "cancelled";
      }}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        if (event.repeat) event.preventDefault();
        else pressed.current = view;
      }}
      onClick={(event) => {
        const pressedView = pressed.current;
        pressed.current = null;
        if (pressedView === "cancelled") return;
        // Assistive technology can activate a button without a preceding down event.
        if (pressedView || event.detail === 0) onActivate(pressedView ?? view);
      }}
    />
  );
}

/** A private retry is offered only while the field is still on its original revision. */
function LiveQuestion({
  controller,
  view,
  field,
  question,
  disabled,
}: {
  controller: LiveInputController;
  view: LiveInputView;
  field: ThreadInputField;
  question: UserInputQuestion;
  disabled: boolean;
}) {
  const local = view.local.get(question.id);
  const answer = local?.value ?? field.value;
  const selectedOptionLabels = "choices" in answer ? [...answer.choices] : [];
  const hasChoices = question.options.length > 0;
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-1.5">
      <legend className="text-xs font-medium wrap-anywhere text-muted-foreground">
        {question.header}
        {question.multiSelect && hasChoices ? " · Select one or more" : null}
      </legend>
      <p className="text-sm whitespace-pre-wrap wrap-anywhere">{question.question}</p>
      {hasChoices && (
        <div className="space-y-1">
          {question.options.map(({ label, description }) => {
            const selected = selectedOptionLabels.includes(label);
            return (
              <Button
                key={label}
                type="button"
                variant="choice"
                size="sm"
                className="flex h-auto min-h-8 w-full gap-2.5 py-1.5 text-left whitespace-normal sm:h-auto pointer-coarse:min-h-11"
                aria-pressed={selected}
                onClick={() => {
                  const next = togglePendingUserInputOptionSelection(
                    question,
                    { selectedOptionLabels },
                    label,
                  );
                  controller.change(field, { choices: next.selectedOptionLabels ?? [] }, view);
                }}
              >
                <span className="min-w-0 flex-1 text-sm leading-snug wrap-anywhere">
                  {label}
                  {description !== label && (
                    <span className="ml-2 text-xs text-muted-foreground">{description}</span>
                  )}
                </span>
                <ComposerChoiceIndicator
                  multiple={question.multiSelect === true}
                  selected={selected}
                />
              </Button>
            );
          })}
        </div>
      )}
      <Textarea
        aria-label={`Answer for ${question.header}`}
        size="sm"
        rows={1}
        maxLength={MAX_DRAFT_ANSWER_LENGTH}
        placeholder={hasChoices ? "Or type your own answer" : "Type your answer"}
        value={"text" in answer ? answer.text : ""}
        onChange={(event) => controller.change(field, { text: event.target.value }, view)}
        onKeyDown={(event) => event.stopPropagation()}
        style={{ maxHeight: "8rem" }}
      />
      {local && !local.writing && !disabled && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          This edit is only on this device.
          <DraftActionButton
            view={view}
            variant="outline"
            size="sm"
            onActivate={(seen) => controller.retry(seen, field)}
          >
            Retry save
          </DraftActionButton>
        </div>
      )}
    </fieldset>
  );
}

/** Page editors are inline. A solo composer editor hides its disclosure until another prompt arrives. */
function LiveEditor({ controller, request, summary }: LiveRequest & { summary?: string | null }) {
  const view = useSyncExternalStore(controller.subscribe, controller.read);
  const [expanded, setExpanded] = useState(false);
  const { remote } = view;
  if (remote.state === "closed") return null;
  const body =
    remote.state === "open" ? (
      <OpenQuestions
        key={remote.draft.accessId}
        controller={controller}
        request={request}
        view={view}
        draft={remote.draft}
      />
    ) : (
      <p role="status" className="px-4 py-2.5 text-sm text-muted-foreground">
        {remote.state === "unavailable"
          ? "To share answers here, select this device in Settings → Connections on the host computer."
          : remote.state === "offline"
            ? "Shared answers are offline. Waiting to reconnect…"
            : "Loading shared answers…"}
      </p>
    );
  if (summary === undefined) return body;
  // Keep the same textarea and its selection while the user is typing.
  const standalone = summary === null;
  return (
    <details
      open={standalone || expanded}
      onFocus={() => {
        if (standalone) setExpanded(true);
      }}
      onBlur={() => {
        if (standalone) setExpanded(false);
      }}
      onToggle={(event) => {
        if (!standalone) setExpanded(event.currentTarget.open);
      }}
    >
      <summary
        hidden={standalone}
        className="cursor-pointer px-4 py-2.5 text-sm font-medium wrap-anywhere select-none"
      >
        {summary}
      </summary>
      {body}
    </details>
  );
}

/** A new grant or reconnect must show the current answers afresh. */
function OpenQuestions({
  controller,
  request,
  view,
  draft,
}: LiveRequest & {
  view: LiveInputView;
  draft: ThreadInputDraft;
}) {
  const { local, attempt } = view;
  const busy = responsePending(view);
  const saving = Array.from(local.values()).some((item) => item.writing);
  const ready = !busy && !local.size && liveInputAnswers(request.questions, draft);
  return (
    <div
      data-live-input-form=""
      className="max-h-[50dvh] min-w-0 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 text-foreground sm:px-5"
    >
      <p role="status" className="text-xs text-muted-foreground">
        {draft.superseded
          ? "This page has been replaced. You can close these questions without answering."
          : busy
            ? "Waiting for the host to finish…"
            : draft.moveQueued
              ? "This thread is waiting to move. Cancel the move to send answers, or close without answering."
              : saving
                ? "Saving draft…"
                : local.size
                  ? "Some edits haven't synced yet."
                  : "Drafts sync across selected devices. Press Send to reply to the agent."}
      </p>
      {request.questions.map((question) => {
        const field = draft.fields.find((entry) => entry.questionId === question.id);
        return (
          field && (
            <LiveQuestion
              key={question.id}
              question={question}
              field={field}
              controller={controller}
              view={view}
              disabled={busy || !!draft.superseded}
            />
          )
        );
      })}
      {attempt?.state === "uncertain" && attempt.action === "dismiss" && !busy && (
        <p role="alert" className="text-sm text-foreground">
          The host did not confirm closing the question. You can try closing it again.
        </p>
      )}
      {(draft.interrupted || (attempt?.state === "uncertain" && attempt.action === "send")) &&
        !busy && (
          <p role="alert" className="text-sm text-foreground">
            Threadlines couldn’t confirm delivery. Check the chat before sending again.
          </p>
        )}
      {view.notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {view.notice}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <DraftActionButton
          view={view}
          variant="outline"
          size="sm"
          disabled={busy || saving}
          onActivate={(seen) => void controller.submit(seen, request.questions, "dismiss")}
        >
          Close without answering
        </DraftActionButton>
        <DraftActionButton
          view={view}
          size="sm"
          disabled={!ready}
          onChangedWhileHeld={controller.changedDuringSend}
          onActivate={(seen) => void controller.submit(seen, request.questions, "send")}
        >
          Send
        </DraftActionButton>
      </div>
    </div>
  );
}

/** Only this exact version of an agent page may display its questions. */
export function LiveInputForm({ pageVersionId }: { pageVersionId: AgentPageVersionId }) {
  const live = useContext(LiveInputContext);
  return live.map(({ scope, request, controller }) =>
    request.liveInput?.page?.versionId === pageVersionId ? (
      <LiveEditor key={scope} request={request} controller={controller} />
    ) : null,
  );
}

/** Keep ordinary decisions reachable while offering each shared question separately. */
export function ComposerLiveInputs({ compact }: { compact: boolean }) {
  const live = useContext(LiveInputContext);
  if (!live.length) return null;
  return (
    <div
      className={cn(
        "min-w-0 overflow-y-auto overscroll-contain border-b border-border/65 bg-muted/20 empty:hidden [&_[data-live-input-form]]:max-h-none",
        compact ? "max-h-[25dvh]" : "max-h-[50dvh]",
      )}
    >
      {live.map(({ scope, request, controller }) => {
        const header = request.questions[0]?.header.trim();
        const summary =
          live.length > 1 || compact
            ? header
              ? `Shared questions · ${header}`
              : "Shared questions"
            : request.liveInput?.page
              ? "Answer the page questions here"
              : null;
        return (
          <LiveEditor key={scope} request={request} controller={controller} summary={summary} />
        );
      })}
    </div>
  );
}

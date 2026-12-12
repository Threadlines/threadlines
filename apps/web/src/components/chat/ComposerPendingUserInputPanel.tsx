import { type ApprovalRequestId } from "@threadlines/contracts";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type PendingUserInput } from "../../session-logic";
import {
  derivePendingUserInputProgress,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, PencilLineIcon, XIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ComposerChoiceIndicator } from "./ComposerChoiceIndicator";
import { ComposerMcpElicitation } from "./ComposerMcpElicitation";
import { formatPendingPrimaryActionLabel } from "./ComposerPrimaryActions";

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  respondingRequestIds: ApprovalRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  /** True while the timeline is scrolled away from the bottom; auto-collapses the panel. */
  isTimelineScrolledAway?: boolean;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  onPrevious: () => void;
  onCustomAnswerChange: (questionId: string, value: string) => void;
  isUnavailable?: boolean;
  isAgentRunning: boolean;
  onRespond?: (requestId: ApprovalRequestId, answers: Record<string, unknown>) => void;
  /**
   * The ways out of a question the agent can be told about
   * (`canLeaveUnanswered`): skip the current one, close the card, or answer
   * in the chat instead.
   */
  onSkip?: () => void;
  onClose?: () => void;
  onReplyInChat?: () => void;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  respondingRequestIds,
  answers,
  questionIndex,
  isTimelineScrolledAway = false,
  onToggleOption,
  onAdvance,
  onPrevious,
  onCustomAnswerChange,
  isUnavailable = false,
  isAgentRunning,
  onRespond,
  onSkip,
  onClose,
  onReplyInChat,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;
  if (activePrompt.elicitation)
    return (
      <ComposerMcpElicitation
        key={activePrompt.requestId}
        prompt={activePrompt.elicitation}
        disabled={
          isUnavailable || respondingRequestIds.includes(activePrompt.requestId) || !onRespond
        }
        onRespond={(answers) => onRespond?.(activePrompt.requestId, answers)}
      />
    );

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      isTimelineScrolledAway={isTimelineScrolledAway}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      onPrevious={onPrevious}
      onCustomAnswerChange={onCustomAnswerChange}
      isUnavailable={isUnavailable}
      isAgentRunning={isAgentRunning}
      leaveUnanswered={
        activePrompt.canLeaveUnanswered === true && onSkip && onClose && onReplyInChat
          ? { onSkip, onClose, onReplyInChat }
          : null
      }
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  isResponding,
  answers,
  questionIndex,
  isTimelineScrolledAway,
  onToggleOption,
  onAdvance,
  onPrevious,
  onCustomAnswerChange,
  isUnavailable,
  isAgentRunning,
  leaveUnanswered,
}: {
  prompt: PendingUserInput;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  isTimelineScrolledAway: boolean;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  onPrevious: () => void;
  onCustomAnswerChange: (questionId: string, value: string) => void;
  isUnavailable: boolean;
  isAgentRunning: boolean;
  leaveUnanswered: {
    readonly onSkip: () => void;
    readonly onClose: () => void;
    readonly onReplyInChat: () => void;
  } | null;
}) {
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  // Give the exclusive empty-set answer its own row and the same keyboard access.
  const displayedOptions = useMemo(() => {
    if (!activeQuestion) return [];
    const { options, multiSelect, noneLabel } = activeQuestion;
    return multiSelect && noneLabel
      ? [...options, { label: noneLabel, description: "Clears other selections" }]
      : options;
  }, [activeQuestion]);
  // Collapsed lets the user read the conversation above before answering. Scrolling
  // away from the timeline bottom auto-collapses; returning re-expands. A manual
  // toggle wins until the next scroll boundary change. State lives in this card
  // (keyed by requestId), so each prompt re-derives from the current scroll state.
  const [isCollapsed, setIsCollapsed] = useState(isTimelineScrolledAway);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const restoreToggleFocusRef = useRef(false);
  const toggleCollapsed = () => {
    restoreToggleFocusRef.current = true;
    setIsCollapsed((collapsed) => !collapsed);
  };
  useLayoutEffect(() => {
    if (restoreToggleFocusRef.current) {
      collapseButtonRef.current?.focus({ preventScroll: true });
      restoreToggleFocusRef.current = false;
    }
  }, [isCollapsed]);
  useEffect(() => {
    setIsCollapsed(isTimelineScrolledAway);
  }, [isTimelineScrolledAway]);
  const handleOptionSelection = useEffectEvent((questionId: string, optionLabel: string) => {
    onToggleOption(questionId, optionLabel);
  });

  // Keyboard shortcut: number keys 1-9 select corresponding options when focus is
  // outside editable fields. Answers are only sent by the explicit submit action.
  useEffect(() => {
    if (!activeQuestion || isResponding || isCollapsed) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (
        target instanceof HTMLElement &&
        target.closest('[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const option = displayedOptions[digit - 1];
      if (!option) return;
      event.preventDefault();
      handleOptionSelection(activeQuestion.id, option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, displayedOptions, isResponding, isCollapsed]);

  if (!activeQuestion) {
    return null;
  }

  if (isCollapsed) {
    return (
      <button
        type="button"
        aria-expanded={false}
        aria-label="Expand questions"
        ref={collapseButtonRef}
        onClick={toggleCollapsed}
        className="group flex w-full min-w-0 cursor-pointer items-center gap-2 px-4 py-2.5 text-left transition-colors hover:bg-muted/30 sm:px-5"
      >
        {prompt.questions.length > 1 ? (
          <span className="flex h-5 shrink-0 items-center rounded-md bg-muted/60 px-1.5 text-[10px] font-medium tabular-nums text-muted-foreground">
            {questionIndex + 1}/{prompt.questions.length}
          </span>
        ) : null}
        <span className="max-w-1/2 truncate text-[11px] font-semibold tracking-widest text-muted-foreground uppercase">
          {activeQuestion.header}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-foreground/80">
          {activeQuestion.question}
        </span>
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
      </button>
    );
  }

  const submitLabel = formatPendingPrimaryActionLabel({
    compact: false,
    isLastQuestion: progress.isLastQuestion,
    isResponding,
    questionIndex,
  });
  const submitDisabled =
    isUnavailable ||
    isResponding ||
    (progress.isLastQuestion ? !progress.isComplete : !progress.canAdvance);

  return (
    // The data attribute lets ChatView measure the expanded height to derive the
    // scroll distance at which auto-collapse becomes safe (no layout feedback).
    <div
      data-composer-questions-expanded="true"
      className="max-h-[50dvh] overflow-y-auto overscroll-contain px-4 py-2.5 sm:px-5"
    >
      <div className="-mx-1.5 -my-1 flex w-[calc(100%+0.75rem)] items-center gap-0.5">
        <button
          type="button"
          aria-expanded={true}
          aria-label="Collapse questions"
          ref={collapseButtonRef}
          onClick={toggleCollapsed}
          className="group/header flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-3 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/40"
        >
          <div className="flex min-w-0 items-center gap-2">
            {prompt.questions.length > 1 ? (
              <span className="flex h-5 shrink-0 items-center rounded-md bg-muted/60 px-1.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                {questionIndex + 1}/{prompt.questions.length}
              </span>
            ) : null}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
              <span className="truncate font-semibold tracking-widest uppercase">
                {activeQuestion.header}
              </span>
              {activeQuestion.multiSelect ? (
                <span>{activeQuestion.noneLabel ? "Select any" : "Select one or more"}</span>
              ) : null}
            </div>
          </div>
          <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground transition-colors group-hover/header:text-foreground">
            <ChevronsDownUpIcon className="size-3.5" />
          </span>
        </button>
        {leaveUnanswered ? (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground"
              onClick={leaveUnanswered.onReplyInChat}
              disabled={isResponding}
              tooltip="Write your answer in the message box instead"
            >
              Reply in chat
            </Button>
            <button
              type="button"
              aria-label="Close questions"
              title="Close the questions. The agent goes on without answers."
              onClick={leaveUnanswered.onClose}
              disabled={isResponding}
              className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <XIcon className="size-3.5" />
            </button>
          </>
        ) : null}
      </div>
      <p className="mt-1 text-sm wrap-anywhere text-foreground/90">{activeQuestion.question}</p>
      {/* Blocking questions need no hint: the transcript already says the turn
          is waiting. Async ones do, since answering later is the new behavior. */}
      {prompt.isBlocking === false ? (
        <p
          className="mt-0.5 text-[11px] leading-4 text-muted-foreground"
          data-composer-question-nonblocking="true"
        >
          {isAgentRunning
            ? "The agent keeps working while you answer."
            : "The agent finished. Your answer starts a follow-up."}
        </p>
      ) : null}
      <div className="mt-2 space-y-0.5">
        {displayedOptions.map((option, index) => {
          const isSelected = progress.selectedOptionLabels.includes(option.label);
          const isNone = activeQuestion.multiSelect && option.label === activeQuestion.noneLabel;
          const shortcutKey = index < 9 ? index + 1 : null;
          return (
            <Button
              key={`${activeQuestion.id}:${option.label}`}
              type="button"
              variant="choice"
              size="sm"
              disabled={isResponding}
              aria-pressed={isSelected}
              onClick={() => handleOptionSelection(activeQuestion.id, option.label)}
              className={cn(
                "group flex h-auto min-h-8 w-full gap-2.5 px-2.5 py-1.5 text-left whitespace-normal sm:h-auto pointer-coarse:min-h-11",
                isNone && "mt-1.5",
              )}
            >
              {shortcutKey !== null ? (
                <kbd
                  className={cn(
                    "flex size-4.5 shrink-0 items-center justify-center rounded text-[10px] font-medium tabular-nums transition-colors duration-150",
                    isSelected
                      ? "bg-primary/20 text-primary-readable"
                      : "bg-muted/40 text-muted-foreground group-hover:bg-muted/60",
                  )}
                >
                  {shortcutKey}
                </kbd>
              ) : null}
              <div className="min-w-0 flex-1 leading-snug wrap-anywhere">
                <span className="text-[13px] font-medium">{option.label}</span>
                {option.description && option.description !== option.label ? (
                  <span className="ml-2 text-xs text-muted-foreground">{option.description}</span>
                ) : null}
              </div>
              <ComposerChoiceIndicator
                multiple={activeQuestion.multiSelect === true && !isNone}
                selected={isSelected}
              />
            </Button>
          );
        })}
        {/* The free-text answer is one more row in the list, styled like an
            option, with the submit action at its end so the panel needs no
            separate button row. Enter submits; Shift+Enter adds a line. */}
        <div
          className={cn(
            "flex w-full flex-wrap items-center gap-2.5 rounded-lg border px-2.5 py-1 transition-colors duration-150",
            progress.usingCustomAnswer
              ? "border-primary/40 bg-primary/8"
              : "border-transparent bg-muted/20 focus-within:border-border/40 focus-within:bg-muted/30",
          )}
        >
          <span
            className={cn(
              "flex size-4.5 shrink-0 items-center justify-center rounded transition-colors duration-150",
              progress.usingCustomAnswer
                ? "bg-primary/20 text-primary-readable"
                : "bg-muted/40 text-muted-foreground",
            )}
          >
            <PencilLineIcon className="size-3" />
          </span>
          <textarea
            aria-label="Custom answer"
            placeholder="Or type your own answer"
            value={progress.customAnswer}
            onChange={(event) => onCustomAnswerChange(activeQuestion.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
                return;
              }
              event.preventDefault();
              if (!submitDisabled) onAdvance();
            }}
            disabled={isResponding}
            rows={1}
            className="field-sizing-content max-h-32 min-w-32 flex-1 resize-none bg-transparent py-1 text-[13px] leading-snug text-foreground placeholder:text-muted-foreground placeholder:not-italic focus:outline-none disabled:opacity-50"
          />
          <div
            data-chat-composer-question-actions="true"
            className="ml-auto flex flex-wrap items-center justify-end gap-1"
          >
            {questionIndex > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="text-muted-foreground"
                onClick={onPrevious}
                disabled={isResponding}
              >
                Previous
              </Button>
            ) : null}
            {leaveUnanswered ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="text-muted-foreground"
                onClick={leaveUnanswered.onSkip}
                disabled={isResponding || isUnavailable}
              >
                Skip
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant={progress.usingCustomAnswer || progress.canAdvance ? "default" : "secondary"}
              onClick={onAdvance}
              disabled={submitDisabled}
            >
              {submitLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
});

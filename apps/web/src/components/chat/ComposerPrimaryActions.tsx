import { Fragment, memo, useState, type PointerEventHandler, type ReactNode } from "react";
import type { FollowUpDelivery, RuntimeMode } from "@threadlines/contracts";
import {
  ChevronDownIcon,
  CornerDownRightIcon,
  ListEndIcon,
  MessageCircleQuestionIcon,
  SquareIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatShortcutLabel } from "../../keybindings";
import type { RuntimeModeOption } from "../../runtimeModeOptions";

interface ComposerPrimaryActionsProps {
  compact: boolean;
  isRunning: boolean;
  showPlanFollowUpPrompt: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  /**
   * Why nothing that starts work can be sent now (a move waits, Part 3b); the
   * send button says it. Stop still works. Absent or null: nothing blocks.
   */
  sendBlockedReason?: string | null;
  isPreparingWorktree: boolean;
  hasSendableContent: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  followUpDelivery: FollowUpDelivery;
  onFollowUpDeliveryChange: (delivery: FollowUpDelivery) => void;
  /** In a room, while another agent works and this message is for a different one. */
  roomDelivery?: ComposerRoomDelivery | null;
  /** Picks, for this message only, between asking now and waiting. */
  onRoomDeliveryChange?: (delivery: FollowUpDelivery) => void;
  /**
   * Set while the turn is over but the thread still waits on background work
   * (a command, an agent). With nothing typed, Stop ends that work; typing
   * brings Send back.
   */
  onStopBackgroundWork?: (() => void) | undefined;
  onInterrupt: () => void;
  onImplementPlanInNewThread: () => void;
}

/** What the send button says it will do with a message typed mid-turn. */
/** How one send differs from what the send button's menu says. */
export interface ComposerSendOptions {
  /** Cmd/Ctrl+Enter: this message goes the other way, and the menu stays as it is. */
  readonly oppositeDelivery?: boolean;
}

export const oppositeFollowUpDelivery = (delivery: FollowUpDelivery): FollowUpDelivery =>
  delivery === "steer" ? "queue" : "steer";

const SEND_SHORTCUT = {
  key: "enter",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
} as const;
/** Cmd/Ctrl+Enter, shown beside the way it would send. */
const OPPOSITE_DELIVERY_SHORTCUT = { ...SEND_SHORTCUT, modKey: true } as const;
/** The send keys take little room beside the send button: ⌘↵, Ctrl+↵, ↵. */
const formatSendKeyLabel = (shortcut: typeof SEND_SHORTCUT | typeof OPPOSITE_DELIVERY_SHORTCUT) =>
  formatShortcutLabel(shortcut).replace(/Enter$/u, "\u21B5");

export const FOLLOW_UP_DELIVERY_LABELS: Record<
  FollowUpDelivery,
  { readonly action: string; readonly menuLabel: string }
> = {
  steer: { action: "Steer active turn", menuLabel: "Steer now" },
  queue: { action: "Send when this reply finishes", menuLabel: "Send when done" },
};

/**
 * A message for one room agent while another works: asked now, answered
 * read-only on the side, or sent once the agent at work finishes. The mode
 * comes from `resolveRoomDelivery`: asking now unless waiting was picked for
 * this message.
 */
export interface ComposerRoomDelivery {
  readonly mode: "ask" | "queue";
  /** False when the picked agent's provider cannot answer on the side. */
  readonly canAsk: boolean;
  readonly hasDestination?: boolean;
  readonly recipientName: string;
  readonly holderName: string;
}

export const roomDeliveryLabels = (delivery: ComposerRoomDelivery) =>
  delivery.mode === "ask"
    ? { action: `Ask ${delivery.recipientName} now` }
    : { action: `Send to ${delivery.recipientName} when ${delivery.holderName} finishes` };

export const formatPendingPrimaryActionLabel = (input: {
  compact: boolean;
  isLastQuestion: boolean;
  isResponding: boolean;
  questionIndex: number;
}) => {
  if (input.isResponding) {
    return "Submitting...";
  }
  if (input.compact) {
    return input.isLastQuestion ? "Submit" : "Next";
  }
  if (!input.isLastQuestion) {
    return "Next question";
  }
  return input.questionIndex > 0 ? "Submit answers" : "Submit answer";
};

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

/** Shared by the normal toolbar and the approval toolbar. */
export const ComposerStopButton = memo(function ComposerStopButton({
  onInterrupt,
  preserveComposerFocusOnPointerDown = false,
  stops = "turn",
}: {
  onInterrupt: () => void;
  preserveComposerFocusOnPointerDown?: boolean;
  /** What pressing it ends: the turn, or the background work a settled turn left. */
  stops?: "turn" | "background-work";
}) {
  return (
    <Button
      type="button"
      size="icon"
      variant="destructive"
      className="rounded-full before:hidden"
      onPointerDown={preserveComposerFocusOnPointerDown ? preventPointerFocus : undefined}
      onClick={onInterrupt}
      aria-label={stops === "turn" ? "Stop generation" : "Stop background work"}
      tooltip={stops === "turn" ? "Stop" : "Stop background work"}
    >
      <SquareIcon className="size-2.5 fill-current" strokeWidth={0} />
    </Button>
  );
});

/** Send button with a menu choosing how a message typed mid-turn goes out. */
function FollowUpSplitButton(props: {
  /** Which way the button sends now, for tests and styling. */
  mode: string;
  action: string;
  icon: ReactNode;
  value: FollowUpDelivery;
  options: ReadonlyArray<{
    value: FollowUpDelivery;
    label: string;
    icon: ReactNode;
    /** Says what the row does on phones, which have no hover labels. */
    hint: string;
    title: string;
    disabled?: boolean;
  }>;
  onChange: (delivery: FollowUpDelivery) => void;
  disabled: boolean;
  pointerFocusProps: { onPointerDown: PointerEventHandler<HTMLElement> } | undefined;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    // One hover for the send button and its arrow, so it doesn't flicker or
    // move between them. Instant: it's what tells you which key does what.
    <Tooltip disabled={menuOpen}>
      <TooltipTrigger
        delay={0}
        render={
          <div
            className="flex items-center"
            data-chat-composer-follow-up-actions="true"
            data-follow-up-mode={props.mode}
          />
        }
      >
        <Button
          type="submit"
          size="icon"
          className="rounded-l-full rounded-r-none"
          {...props.pointerFocusProps}
          disabled={props.disabled}
          aria-label={props.action}
        >
          {props.icon}
        </Button>
        <Menu onOpenChange={setMenuOpen}>
          <MenuTrigger
            render={
              // Not size="icon": its desktop size outranks a width set here.
              // Wider for fingers; the touch area starts at the divider, so a
              // tap on the send half can't open the menu by mistake.
              <Button
                variant="default"
                className="w-7 rounded-l-none rounded-r-full border-l-white/12 px-0 pointer-coarse:after:left-0 pointer-coarse:after:min-w-9 sm:w-5"
                aria-label="Choose how this message is sent"
                {...props.pointerFocusProps}
                disabled={props.disabled}
              />
            }
          >
            <ChevronDownIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="end" side="top" className="max-w-72">
            <MenuRadioGroup
              value={props.value}
              onValueChange={(value) => {
                if (value === "steer" || value === "queue") {
                  props.onChange(value);
                }
              }}
            >
              {props.options.map((option) => (
                <MenuRadioItem
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled === true}
                  title={option.title}
                  className="pe-2"
                >
                  {option.icon}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{option.label}</span>
                    <span className="block text-muted-foreground text-xs sm:hidden">
                      {option.hint}
                    </span>
                  </span>
                  {option.value !== props.value && option.disabled !== true ? (
                    <MenuShortcut className="ps-1 tracking-normal max-sm:hidden">
                      {formatSendKeyLabel(OPPOSITE_DELIVERY_SHORTCUT)}
                    </MenuShortcut>
                  ) : null}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </TooltipTrigger>
      <TooltipPopup align="end" side="top">
        {/* Both ways it can go, by the keys that send them: what Enter does
            first, then the way the other key sends this one message. */}
        <span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
          {props.options
            .filter((option) => option.disabled !== true)
            .toSorted((left, right) =>
              left.value === props.value ? -1 : right.value === props.value ? 1 : 0,
            )
            .map((option) => {
              const isCurrent = option.value === props.value;
              return (
                <Fragment key={option.value}>
                  <span className={isCurrent ? undefined : "text-muted-foreground"}>
                    {option.label}
                  </span>
                  <kbd className="text-right font-sans text-muted-foreground">
                    {formatSendKeyLabel(isCurrent ? SEND_SHORTCUT : OPPOSITE_DELIVERY_SHORTCUT)}
                  </kbd>
                </Fragment>
              );
            })}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * Send for a message to one room agent while another works: asks now or
 * waits, as `roomDelivery` says. Shared by the normal toolbar and the
 * approval toolbar.
 */
export const ComposerRoomSendButton = memo(function ComposerRoomSendButton({
  roomDelivery,
  onRoomDeliveryChange,
  disabled,
  preserveComposerFocusOnPointerDown = false,
}: {
  roomDelivery: ComposerRoomDelivery;
  onRoomDeliveryChange?: ((delivery: FollowUpDelivery) => void) | undefined;
  disabled: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
}) {
  const labels = roomDeliveryLabels(roomDelivery);
  return (
    <FollowUpSplitButton
      mode={roomDelivery.mode}
      action={labels.action}
      icon={
        roomDelivery.mode === "queue" ? (
          <ListEndIcon className="size-3.5" />
        ) : (
          <MessageCircleQuestionIcon className="size-3.5" />
        )
      }
      value={roomDelivery.mode === "ask" ? "steer" : "queue"}
      options={[
        {
          value: "steer",
          label: "Ask now",
          icon: <MessageCircleQuestionIcon />,
          hint: roomDelivery.canAsk
            ? "Answers now and can only read"
            : roomDelivery.hasDestination
              ? "Side answers can't message other chats"
              : "Can't answer while another agent works",
          disabled: !roomDelivery.canAsk,
          title: roomDelivery.canAsk
            ? `${roomDelivery.recipientName} answers now and can only read, while ${roomDelivery.holderName} keeps working`
            : roomDelivery.hasDestination
              ? "Side answers can't message other chats"
              : `${roomDelivery.recipientName} can't answer while another agent works`,
        },
        {
          value: "queue",
          label: `After ${roomDelivery.holderName}`,
          icon: <ListEndIcon />,
          hint: `Waits for ${roomDelivery.holderName} to finish`,
          title: `Send to ${roomDelivery.recipientName} when ${roomDelivery.holderName} finishes`,
        },
      ]}
      onChange={(delivery) => onRoomDeliveryChange?.(delivery)}
      disabled={disabled}
      pointerFocusProps={
        preserveComposerFocusOnPointerDown ? { onPointerDown: preventPointerFocus } : undefined
      }
    />
  );
});

/**
 * Send while an approval waits: the approval is declined and the message
 * steers the agent instead (ChatView's send path does both).
 */
export const ComposerDeclineAndSendButton = memo(function ComposerDeclineAndSendButton({
  disabled,
  preserveComposerFocusOnPointerDown = false,
}: {
  disabled: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
}) {
  return (
    <Button
      type="submit"
      size="icon"
      className="rounded-full"
      onPointerDown={preserveComposerFocusOnPointerDown ? preventPointerFocus : undefined}
      disabled={disabled}
      aria-label="Decline and send"
      tooltip="Decline and send"
    >
      <CornerDownRightIcon className="size-3.5" />
    </Button>
  );
});

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  compact,
  isRunning,
  showPlanFollowUpPrompt,
  promptHasText,
  isSendBusy,
  isConnecting,
  isEnvironmentUnavailable,
  sendBlockedReason = null,
  isPreparingWorktree,
  hasSendableContent,
  preserveComposerFocusOnPointerDown = false,
  runtimeMode,
  runtimeModeOptions,
  onRuntimeModeChange,
  followUpDelivery,
  onFollowUpDeliveryChange,
  roomDelivery = null,
  onRoomDeliveryChange,
  onStopBackgroundWork,
  onInterrupt,
  onImplementPlanInNewThread,
}: ComposerPrimaryActionsProps) {
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  const sendUnavailable =
    isSendBusy || isConnecting || isEnvironmentUnavailable || sendBlockedReason !== null;

  // Something typed that can't go: one send button, saying why on hover.
  if (sendBlockedReason !== null && hasSendableContent) {
    return <ComposerBlockedSendButton reason={sendBlockedReason} />;
  }

  // Also while the agent at work only waits on background work, when there
  // is no turn to steer or stop.
  if (roomDelivery !== null && hasSendableContent) {
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <ComposerRoomSendButton
          roomDelivery={roomDelivery}
          onRoomDeliveryChange={onRoomDeliveryChange}
          disabled={sendUnavailable}
          preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
        />
      </div>
    );
  }

  if (isRunning) {
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        {hasSendableContent ? (
          <FollowUpSplitButton
            mode={followUpDelivery}
            action={FOLLOW_UP_DELIVERY_LABELS[followUpDelivery].action}
            icon={
              followUpDelivery === "queue" ? (
                <ListEndIcon className="size-3.5" />
              ) : (
                <CornerDownRightIcon className="size-3.5" />
              )
            }
            value={followUpDelivery}
            options={[
              {
                value: "steer",
                label: FOLLOW_UP_DELIVERY_LABELS.steer.menuLabel,
                icon: <CornerDownRightIcon />,
                hint: "Adds to the reply in progress",
                title: "Add this message to the reply in progress",
              },
              {
                value: "queue",
                label: FOLLOW_UP_DELIVERY_LABELS.queue.menuLabel,
                icon: <ListEndIcon />,
                hint: "Waits for the reply to finish",
                title: "Wait for the reply to finish, then send",
              },
            ]}
            onChange={onFollowUpDeliveryChange}
            disabled={sendUnavailable}
            pointerFocusProps={pointerFocusProps}
          />
        ) : (
          <ComposerStopButton
            onInterrupt={onInterrupt}
            preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
          />
        )}
      </div>
    );
  }

  const backgroundWorkStop =
    onStopBackgroundWork && !isSendBusy && !isConnecting ? (
      <ComposerStopButton
        onInterrupt={onStopBackgroundWork}
        preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
        stops="background-work"
      />
    ) : null;

  if (showPlanFollowUpPrompt) {
    if (promptHasText || hasSendableContent) {
      return (
        <Button
          type="submit"
          size="sm"
          className={cn("rounded-full", compact ? "h-9 px-3 sm:h-8" : "h-9 px-4 sm:h-8")}
          {...pointerFocusProps}
          disabled={sendUnavailable || !hasSendableContent}
        >
          {isConnecting || isSendBusy ? "Sending..." : "Refine"}
        </Button>
      );
    }

    const implementActions = (
      <div data-chat-composer-implement-actions="true" className="flex items-center justify-end">
        <Button
          type="submit"
          size="sm"
          className="h-9 rounded-l-full rounded-r-none px-4 sm:h-8"
          {...pointerFocusProps}
          disabled={sendUnavailable}
        >
          {isConnecting || isSendBusy ? "Sending..." : "Implement"}
        </Button>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant="default"
                className="h-9 rounded-l-none rounded-r-full border-l-white/12 px-2 sm:h-8"
                aria-label="Implementation actions"
                {...pointerFocusProps}
                disabled={sendUnavailable}
              />
            }
          >
            <ChevronDownIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end" side="top">
            <MenuItem disabled={sendUnavailable} onClick={() => void onImplementPlanInNewThread()}>
              Implement in a new thread
            </MenuItem>
            {runtimeModeOptions.length > 1 ? (
              <>
                <MenuSeparator />
                <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
                  Implement using
                </div>
                <MenuRadioGroup
                  value={runtimeMode}
                  // Shown is the level the chat runs at, which can differ from
                  // the one chosen: picking it pins it.
                  onValueChange={(value) => {
                    if (!value) return;
                    onRuntimeModeChange(value as RuntimeMode);
                  }}
                >
                  {runtimeModeOptions.map((option) => (
                    <MenuRadioItem
                      key={option.mode}
                      value={option.mode}
                      disabled={option.disabled === true}
                      title={
                        option.disabled && option.disabledReason
                          ? option.disabledReason
                          : option.description
                      }
                    >
                      {option.label}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    );
    // Typing turns this into Refine, as it turns Stop into Send elsewhere.
    return backgroundWorkStop ? (
      <div className="flex shrink-0 items-center gap-1.5">
        {backgroundWorkStop}
        {implementActions}
      </div>
    ) : (
      implementActions
    );
  }

  if (backgroundWorkStop && !hasSendableContent) {
    return backgroundWorkStop;
  }

  return (
    <button
      type="submit"
      className={SEND_BUTTON_CLASS_NAME}
      {...pointerFocusProps}
      disabled={sendUnavailable || !hasSendableContent}
      aria-label={
        sendBlockedReason !== null
          ? sendBlockedReason
          : isEnvironmentUnavailable
            ? "Environment disconnected"
            : isConnecting
              ? "Connecting"
              : isPreparingWorktree
                ? "Preparing worktree"
                : isSendBusy
                  ? "Sending"
                  : "Send message"
      }
    >
      {isConnecting || isSendBusy ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          className="animate-spin"
          aria-hidden="true"
        >
          <circle
            cx="7"
            cy="7"
            r="5.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeDasharray="20 12"
          />
        </svg>
      ) : (
        <SendArrowIcon />
      )}
    </button>
  );
});

// The transparent edge gives the 36px disk a 44px tap area on phones.
// Keep its center aligned with Stop when the turn starts.
const SEND_BUTTON_CLASS_NAME =
  "flex h-9 w-9 enabled:cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors duration-150 hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-30 sm:h-8 sm:w-8 phone:max-sm:-mx-1 phone:max-sm:size-11 phone:max-sm:border-4 phone:max-sm:border-transparent phone:max-sm:bg-clip-padding";

function SendArrowIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The send button while nothing new can go (ComposerPrimaryActionsProps.
 * sendBlockedReason): disabled, named by why, and saying it on hover. The
 * hover lands on its wrapper, since a disabled button takes no pointer.
 */
function ComposerBlockedSendButton({ reason }: { reason: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        render={<span className="inline-flex shrink-0" data-testid="composer-send-blocked" />}
      >
        <button type="submit" className={SEND_BUTTON_CLASS_NAME} disabled aria-label={reason}>
          <SendArrowIcon />
        </button>
      </TooltipTrigger>
      <TooltipPopup align="end" side="top" className="max-w-64 whitespace-normal">
        {reason}
      </TooltipPopup>
    </Tooltip>
  );
}

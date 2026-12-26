import type { ComponentProps } from "react";

// The transparent edge gives the 36px disk a 44px tap area on phones.
// Keep its center aligned with Stop when the turn starts.
const SEND_BUTTON_CLASS_NAME =
  "flex h-9 w-9 enabled:cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors duration-150 hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-30 sm:h-8 sm:w-8 phone:max-sm:-mx-1 phone:max-sm:size-11 phone:max-sm:border-4 phone:max-sm:border-transparent phone:max-sm:bg-clip-padding";

/**
 * The composer's round send button, spinning while its message goes out. The
 * start screen's first message is sent with the same one.
 */
export function ComposerSendButton({
  isBusy = false,
  type = "submit",
  ...props
}: Omit<ComponentProps<"button">, "children" | "className"> & {
  readonly isBusy?: boolean;
  /** What a press does, or why it can't. */
  readonly "aria-label": string;
}) {
  return (
    <button type={type} className={SEND_BUTTON_CLASS_NAME} {...props}>
      {isBusy ? (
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
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}

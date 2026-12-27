import type { WaitingUpdateNote } from "../../lib/whatsNew.logic";
import { cn } from "../../lib/utils";

/**
 * What the waiting update brings, in the rail's update card before the
 * restart: a stable release's title, or how many changes a nightly has and its
 * first few. A tooltip can't scroll, so its button opens the rest in "What's
 * new". The keyboard can't reach into a tooltip; there, "What's new" has the
 * waiting version in its menu.
 */
export function RailUpdateNote({
  note: { line, changes, action },
  onAction,
}: {
  readonly note: WaitingUpdateNote;
  readonly onAction: () => void;
}) {
  return (
    // Wraps rather than stretching the card for a long title or change.
    <div className="grid gap-1 pb-1 text-[11.5px] leading-4" data-testid="rail-update-card-note">
      <span className="max-w-64">{line}</span>
      {changes.length > 0 ? (
        <ul className="grid max-w-88 list-disc gap-0.5 ps-3.5 text-pretty marker:text-muted-foreground">
          {changes.map((text, index) => (
            <li key={`${index}:${text}`}>
              {/* Cut only where the button leads to the whole text. */}
              <span className={cn(action !== null && "line-clamp-2")}>{text}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {action !== null ? (
        <button
          type="button"
          className={cn(
            "cursor-pointer justify-self-start rounded-sm font-medium text-primary-readable underline-offset-2 hover:underline focus-ring",
            changes.length > 0 && "ms-3.5",
          )}
          onClick={onAction}
        >
          {action}
        </button>
      ) : null}
    </div>
  );
}

import { CheckIcon, CircleIcon } from "lucide-react";
import { cn } from "~/lib/utils";

/** Show the selection and whether options can be combined, even without color. */
export function ComposerChoiceIndicator({
  multiple,
  selected,
}: {
  multiple: boolean;
  selected: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-4 shrink-0 items-center justify-center border",
        multiple ? "rounded-[var(--app-radius-badge)]" : "rounded-full",
        selected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground",
      )}
    >
      {selected &&
        (multiple ? (
          <CheckIcon className="size-3.5 opacity-100" strokeWidth={3} />
        ) : (
          <CircleIcon className="size-2 fill-current opacity-100" />
        ))}
    </span>
  );
}

import { cn } from "~/lib/utils";

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-sm bg-muted [--skeleton-highlight:--alpha(var(--color-white)/64%)] after:pointer-events-none after:absolute after:inset-0 after:animate-skeleton after:bg-[linear-gradient(120deg,transparent_25%,var(--skeleton-highlight)_50%,transparent_75%)] after:will-change-transform motion-reduce:after:animate-none dark:[--skeleton-highlight:--alpha(var(--color-white)/4%)]",
        className,
      )}
      data-slot="skeleton"
      {...props}
    />
  );
}

export { Skeleton };

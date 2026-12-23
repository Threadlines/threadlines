import { ChevronDownIcon } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { openExternalUrl } from "~/lib/externalLinks";
import { cn } from "~/lib/utils";
import {
  type ContextWindowSnapshot,
  deriveCachedInputRate,
  formatContextWindowPercentage,
  formatContextWindowTokens,
  formatThreadUsageCredits,
  formatThreadUsageUsd,
} from "~/lib/contextWindow";
import {
  type ComposerUsageRing,
  type ProviderAccountUsagePresentation,
  composerUsageRings,
  usageMeterColor,
  usageRingPaceMark,
} from "~/lib/providerUsage";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsagePaceMark, usagePaceCutoutStyle, usagePaceLabel } from "../usage/UsagePaceMark";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function isDomNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "nodeType" in value;
}

const contextWindowActionButtonClassName =
  "h-5 shrink-0 cursor-pointer rounded-sm border border-border/70 px-1.5 font-medium text-[10px] text-foreground leading-none transition-colors hover:border-border hover:bg-muted hover:text-foreground focus-visible:border-focus-ring focus-visible:bg-muted focus-visible:outline-none disabled:pointer-events-none disabled:cursor-default disabled:opacity-55";

/**
 * Where each usage ring sits inside the meter's 24px circle, by how many it
 * draws: one ring as thick as the context ring, three as thin as stays
 * legible. `dot` is the context dot in the middle.
 */
const USAGE_RING_GEOMETRY: Readonly<
  Record<
    number,
    { readonly radii: ReadonlyArray<number>; readonly strokeWidth: number; readonly dot: number }
  >
> = {
  1: { radii: [9.75], strokeWidth: 3, dot: 2.5 },
  2: { radii: [10.25, 6.25], strokeWidth: 2.5, dot: 2.1 },
  3: { radii: [10.8, 7.55, 4.3], strokeWidth: 2.1, dot: 1.45 },
};

/** Context at or above this (rounded) puts a dot in the middle of the usage rings. */
export const CONTEXT_DOT_THRESHOLD_PERCENT = 75;

/** A ring's track: holds up on light, dark and custom themes alike. */
const USAGE_RING_TRACK = "color-mix(in oklab, var(--color-muted-foreground) 17%, transparent)";
const LEGEND_ON = "color-mix(in oklab, var(--color-foreground) 80%, transparent)";
const LEGEND_OFF = "color-mix(in oklab, var(--color-muted-foreground) 30%, transparent)";

function usageRingGeometry(count: number) {
  return USAGE_RING_GEOMETRY[Math.max(1, Math.min(3, count))]!;
}

/** A radial segment of the ring at `angle`, from radius `inner` to `outer`. */
function radialSegment(angle: number, inner: number, outer: number) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x1: 12 + inner * cos,
    y1: 12 + inner * sin,
    x2: 12 + outer * cos,
    y2: 12 + outer * sin,
  };
}

function usageRingFill(ring: ComposerUsageRing): string {
  return usageMeterColor(ring.usedPercent, ring.warning) ?? "var(--color-primary)";
}

/**
 * A small copy of the meter beside a popover row, with the ring (or the
 * context dot) that row is drawn as picked out.
 */
function UsageRingLegend(props: { count: number; ringIndex?: number; context?: boolean }) {
  const geometry = usageRingGeometry(props.count);
  const strokeWidth = Math.max(2.4, geometry.strokeWidth);
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-3.5 shrink-0"
      aria-hidden="true"
      data-usage-ring-legend={props.context ? "context" : String(props.ringIndex)}
    >
      <g transform="rotate(-90 12 12)">
        {geometry.radii.slice(0, props.count).map((radius, index) => (
          <circle
            key={radius}
            cx="12"
            cy="12"
            r={radius}
            fill="none"
            stroke={index === props.ringIndex ? LEGEND_ON : LEGEND_OFF}
            strokeWidth={strokeWidth}
          />
        ))}
      </g>
      {props.context ? <circle cx="12" cy="12" r={geometry.dot + 0.6} fill={LEGEND_ON} /> : null}
    </svg>
  );
}

/**
 * One account usage line: its label and detail over a bar, with the pace mark
 * when the window's length is known. With `onOpen` the whole line is a button
 * (the Usage page), plain until hover like the rest of a popover's rows.
 * `legend` shows which ring of the meter the line is; `dimmed` marks a
 * limit the next message doesn't spend.
 */
function AccountUsageBar(props: {
  usageLabel: string;
  rowLabel: string;
  detail: string;
  usedPercent: number;
  warning: boolean;
  unlimited?: boolean | undefined;
  elapsedPercent?: number | undefined;
  paceDetail?: string | undefined;
  onOpen?: (() => void) | undefined;
  legend?: ReactNode;
  dimmed?: boolean | undefined;
}) {
  const meterColor = usageMeterColor(props.usedPercent, props.warning);
  const meterLabel = props.unlimited
    ? `${props.usageLabel} ${props.rowLabel} ${props.detail}`
    : `${props.usageLabel} ${props.rowLabel} ${props.usedPercent}% used${usagePaceLabel(props.paceDetail)}`;
  const hasPaceMark =
    !props.unlimited && props.elapsedPercent !== undefined && props.paceDetail !== undefined;
  const content = (
    <>
      <span className="flex min-w-0 items-baseline justify-between gap-3 text-xs">
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5",
            props.dimmed ? "text-muted-foreground" : "font-medium text-foreground",
          )}
        >
          {props.rowLabel}
          {props.legend}
        </span>
        <span className="min-w-0 text-right text-muted-foreground">{props.detail}</span>
      </span>
      {!props.unlimited ? (
        <span
          role="meter"
          aria-label={meterLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={props.usedPercent}
          className={cn("relative block h-1", props.dimmed && "opacity-50")}
        >
          <span
            className="block h-full w-full overflow-hidden rounded-full bg-muted"
            style={usagePaceCutoutStyle(hasPaceMark ? props.elapsedPercent : undefined)}
          >
            <span
              className={cn(
                "block h-full rounded-full transition-[width]",
                !meterColor && "bg-primary",
              )}
              style={{ width: `${props.usedPercent}%`, backgroundColor: meterColor }}
            />
          </span>
          {hasPaceMark ? (
            <UsagePaceMark
              elapsedPercent={props.elapsedPercent!}
              usedPercent={props.usedPercent}
              detail={props.paceDetail!}
            />
          ) : null}
        </span>
      ) : null}
    </>
  );
  if (!props.onOpen) return <div className="flex flex-col gap-1">{content}</div>;
  return (
    <button
      type="button"
      aria-label={`${meterLabel}. Open usage`}
      onClick={props.onOpen}
      className="-mx-1.5 -my-1 flex w-[calc(100%+--spacing(3))] cursor-pointer flex-col gap-1 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
    >
      {content}
    </button>
  );
}

/** Swatches keyed by the provider's own id for a category, or by its name when that
 *  is unknown (an id reads as its name), so a category looks the same in every
 *  thread: conversation content is the primary color, the things the
 *  session was given (prompt, tools, memory, skills) each get a fixed hue, and
 *  reserved-but-empty space is gray. Unknown names share one fallback. */
const CONTEXT_CATEGORY_COLOR_CLASS_NAMES: Readonly<Record<string, string>> = {
  messages: "bg-primary",
  "system prompt": "bg-context-system-prompt",
  "system tools": "bg-context-system-tools",
  "mcp tools": "bg-context-mcp-tools",
  "memory files": "bg-context-memory-files",
  skills: "bg-context-skills",
  files: "bg-primary/70",
  commands: "bg-primary/45",
  reasoning: "bg-primary/30",
};
const CONTEXT_BUFFER_COLOR_CLASS_NAME = "bg-muted-foreground/45";
const CONTEXT_CATEGORY_FALLBACK_COLOR_CLASS_NAME = "bg-context-other";

type ContextCategory = NonNullable<ContextWindowSnapshot["contextCategories"]>[number];

/** Space held back for compaction. Older servers send only the row's name. */
function isContextBuffer(category: ContextCategory): boolean {
  return category.reserved ?? /^(?:auto)?compact buffer$/iu.test(category.name.trim());
}

function contextCategoryColorClassName(category: ContextCategory): string {
  if (isContextBuffer(category)) return CONTEXT_BUFFER_COLOR_CLASS_NAME;
  return (
    CONTEXT_CATEGORY_COLOR_CLASS_NAMES[category.id?.replaceAll("_", " ") ?? ""] ??
    CONTEXT_CATEGORY_COLOR_CLASS_NAMES[category.name.trim().toLowerCase()] ??
    CONTEXT_CATEGORY_FALLBACK_COLOR_CLASS_NAME
  );
}

/** What is left once the space held back for compaction is taken off, so the
 *  rows of the breakdown add up to the window. */
function contextFreeSpace(usage: ContextWindowSnapshot | null): {
  readonly tokens: number | null;
  readonly percentage: number | null;
} {
  const remaining = usage?.remainingTokens ?? null;
  const maxTokens = usage?.maxTokens ?? null;
  const buffer = (usage?.contextCategories ?? [])
    .filter(isContextBuffer)
    .reduce((sum, category) => sum + category.tokens, 0);
  if (remaining === null || maxTokens === null || maxTokens <= 0 || buffer === 0) {
    return { tokens: remaining, percentage: usage?.remainingPercentage ?? null };
  }
  const tokens = Math.max(0, remaining - buffer);
  return { tokens, percentage: (tokens / maxTokens) * 100 };
}

type ContextBreakdownSegment = {
  readonly key: string;
  readonly name: string;
  readonly tokens: number;
  readonly percentage: number;
  readonly colorClassName: string;
};

/** Providers without a category breakdown (Codex) collapse to one used-vs-free
 *  segment so the bar renders through the same path. */
function buildContextBreakdownSegments(
  usage: ContextWindowSnapshot | null,
): ReadonlyArray<ContextBreakdownSegment> {
  const maxTokens = usage?.maxTokens ?? null;
  if (!usage || maxTokens === null || maxTokens <= 0) {
    return [];
  }

  const toPercentage = (tokens: number) => Math.max(0, Math.min(100, (tokens / maxTokens) * 100));
  const categories = usage.contextCategories ?? null;
  if (categories && categories.length > 0) {
    // The bar and legend display largest-first, with the space held back last,
    // next to the free space. Colors come from the name, so the sort never
    // reshuffles them.
    return categories
      .map((category, index) => {
        const reserved = isContextBuffer(category);
        // Used tokens can eat into the space held back, down to none.
        const tokens = reserved
          ? Math.min(category.tokens, usage.remainingTokens ?? category.tokens)
          : category.tokens;
        return {
          key: `${index}-${category.name}`,
          name: category.name,
          tokens,
          percentage: toPercentage(tokens),
          colorClassName: contextCategoryColorClassName(category),
          reserved,
        };
      })
      .sort(
        (left, right) =>
          Number(left.reserved) - Number(right.reserved) || right.tokens - left.tokens,
      );
  }

  if (usage.usedTokens <= 0) {
    return [];
  }
  return [
    {
      key: "used",
      name: "Used",
      tokens: usage.usedTokens,
      percentage: usage.usedPercentage ?? toPercentage(usage.usedTokens),
      colorClassName: "bg-primary",
    },
  ];
}

function ContextBreakdownLegendRow(props: {
  swatchClassName: string;
  name: string;
  tokens: number | null;
  percentage: number | null;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 leading-tight">
      <span
        aria-hidden="true"
        className={cn("size-2 shrink-0 rounded-sm", props.swatchClassName)}
      />
      <span className="min-w-0 flex-1 truncate text-foreground text-xs">{props.name}</span>
      <span className="shrink-0 text-muted-foreground text-xs">
        {formatContextWindowTokens(props.tokens)}
      </span>
      <span className="w-9 shrink-0 text-right text-foreground text-xs tabular-nums">
        {formatContextWindowPercentage(props.percentage) ?? "–"}
      </span>
    </div>
  );
}

export function ContextWindowMeter(props: {
  usage: ContextWindowSnapshot | null;
  accountUsage?: ProviderAccountUsagePresentation | null;
  /** The Sign in to offer beside a usage notice that asks for one. */
  accountUsageSignIn?: ReactNode | undefined;
  contextWindowLabel?: string | null;
  onResetAccountUsage?: (() => void) | undefined;
  accountUsageResetInFlight?: boolean | undefined;
  /** Opens the Usage page; makes each usage line in the popover a button. */
  onOpenUsage?: (() => void) | undefined;
  onCompactContext?: (() => void) | undefined;
  contextCompactDisabled?: boolean | undefined;
  contextCompactInFlight?: boolean | undefined;
  contextCompactDisabledReason?: string | null | undefined;
  /**
   * Names of the model the next message goes to (display name, short name,
   * slug, aliases). Only limits that count for it become rings; another
   * model's own caps sit dimmed in the popover. Unset: every limit counts.
   */
  modelNames?: ReadonlyArray<string> | undefined;
  /** That model's name as shown, for "Not counted for Opus 5.5". */
  modelLabel?: string | null | undefined;
}) {
  const { usage, contextWindowLabel } = props;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const suppressHoverOpenRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);
  const [isPinnedOpen, setIsPinnedOpen] = useState(false);
  const [isHoverOpenSuppressed, setIsHoverOpenSuppressed] = useState(false);
  const [isBreakdownOpen, setIsBreakdownOpen] = useState(false);
  const [isThreadUsageOpen, setIsThreadUsageOpen] = useState(false);
  // The popover draws no calendar, so usage that is only a token calendar
  // (an API key, or a restart before the first check) has nothing to show.
  const accountUsage =
    props.accountUsage &&
    (props.accountUsage.windows.length > 0 ||
      (props.accountUsage.balances?.length ?? 0) > 0 ||
      props.accountUsage.notice ||
      props.accountUsage.spendControl ||
      props.accountUsage.extraUsage ||
      props.accountUsage.resetCredits ||
      props.accountUsage.externalResets ||
      props.accountUsage.reachedLimit)
      ? props.accountUsage
      : null;
  const { modelNames } = props;
  const usageRings = useMemo(
    () => composerUsageRings(props.accountUsage, modelNames),
    [props.accountUsage, modelNames],
  );
  const rings = usageRings.rings;
  const ringGeometry = usageRingGeometry(rings.length);
  // Mask ids are document-wide: each meter keeps its own.
  const paceMaskIdBase = `usage-ring-pace-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const ringPaceMarks = rings.map((ring) => usageRingPaceMark(ring, ringGeometry.strokeWidth));
  const ringIndexByKey = new Map(rings.map((ring, index) => [ring.key, index]));
  const ringLegend = (key: string) => {
    const index = ringIndexByKey.get(key);
    return index === undefined ? undefined : (
      <UsageRingLegend count={rings.length} ringIndex={index} />
    );
  };
  const hasPrimaryAccountUsageContent =
    accountUsage !== null &&
    (Boolean(accountUsage.resetCredits || accountUsage.externalResets) ||
      (accountUsage.balances?.length ?? 0) > 0 ||
      Boolean(accountUsage.spendControl) ||
      usageRings.applicableWindows.length > 0 ||
      ringIndexByKey.has("account-limit") ||
      Boolean(accountUsage.extraUsage) ||
      Boolean(accountUsage.notice));
  const contextRoundedPercent =
    usage?.usedPercentage != null ? Math.round(usage.usedPercentage) : null;
  const showContextDot =
    contextRoundedPercent !== null && contextRoundedPercent >= CONTEXT_DOT_THRESHOLD_PERCENT;
  const breakdownSegments = buildContextBreakdownSegments(usage);
  const freeSpace = contextFreeSpace(usage);
  const hasContextCategories = (usage?.contextCategories?.length ?? 0) > 0;
  const threadUsage = usage?.threadUsage ?? null;
  const threadUsageSummary = useMemo(() => {
    if (!threadUsage) return null;
    const parts: string[] = [];
    if (threadUsage.estimatedUsageCreditsMicros > 0) {
      parts.push(formatThreadUsageCredits(threadUsage.estimatedUsageCreditsMicros));
    }
    if (threadUsage.nativeUsageUsdMicros !== undefined) {
      parts.push(formatThreadUsageUsd(threadUsage.nativeUsageUsdMicros));
    } else if (threadUsage.estimatedUsageUsdMicros !== undefined) {
      parts.push(`~${formatThreadUsageUsd(threadUsage.estimatedUsageUsdMicros)}`);
    }
    return parts.length > 0 ? parts.join(" ⋅ ") : null;
  }, [threadUsage]);
  const hasThreadUsageGroups = (threadUsage?.groups.length ?? 0) > 0;
  const cachedInputRate = deriveCachedInputRate(usage);
  const cachedInputDetail = cachedInputRate
    ? `${formatContextWindowPercentage(cachedInputRate.percentage) ?? "0%"} ⋅ ${formatContextWindowTokens(
        cachedInputRate.cachedTokens,
      )} of ${formatContextWindowTokens(cachedInputRate.inputTokens)} input tokens`
    : null;
  const usedPercentage = formatContextWindowPercentage(usage?.usedPercentage ?? null);
  const normalizedPercentage = Math.max(0, Math.min(100, usage?.usedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (normalizedPercentage / 100) * circumference;
  const showCompactButton =
    props.onCompactContext !== undefined || props.contextCompactDisabledReason !== undefined;
  const compactButtonDisabled =
    props.contextCompactDisabled === true ||
    props.contextCompactInFlight === true ||
    props.onCompactContext === undefined;
  const compactButtonTooltip =
    props.contextCompactDisabledReason ??
    (props.contextCompactInFlight === true
      ? "Context compaction is running."
      : "Best used near the context limit.");

  const contextAriaLabel = !usage
    ? "Context window — no tokens used yet"
    : usage.maxTokens !== null && usedPercentage
      ? `Context window ${usedPercentage} used`
      : `Context window ${formatContextWindowTokens(usage.usedTokens)} tokens used`;
  const usageAriaLabel = rings
    .map((ring) =>
      ring.key === "account-limit"
        ? "limit reached"
        : ring.reachedLimit
          ? `${ring.label} limit reached`
          : `${ring.label} ${Math.round(ring.usedPercent)}% used`,
    )
    .join(", ");
  const onOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen && suppressHoverOpenRef.current) {
      return;
    }
    setIsOpen(nextOpen);
    if (!nextOpen) {
      setIsPinnedOpen(false);
    }
  }, []);
  const allowHoverOpen = useCallback(() => {
    suppressHoverOpenRef.current = false;
    setIsHoverOpenSuppressed(false);
  }, []);
  const onTogglePinnedOpen = useCallback(() => {
    allowHoverOpen();
    setIsPinnedOpen((currentPinnedOpen) => {
      const nextPinnedOpen = !currentPinnedOpen;
      setIsOpen(nextPinnedOpen);
      return nextPinnedOpen;
    });
  }, [allowHoverOpen]);
  useLayoutEffect(() => {
    if (!isOpen) return;

    const handleDocumentInteraction = (event: Event) => {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      const targetNodes = path.filter(isDomNode);
      if (targetNodes.length === 0 && isDomNode(event.target)) {
        targetNodes.push(event.target);
      }
      if (
        targetNodes.some(
          (target) => triggerRef.current?.contains(target) || popupRef.current?.contains(target),
        )
      ) {
        return;
      }
      suppressHoverOpenRef.current = true;
      setIsHoverOpenSuppressed(true);
      onOpenChange(false);
    };

    document.addEventListener("pointerdown", handleDocumentInteraction, true);
    document.addEventListener("mousedown", handleDocumentInteraction, true);
    document.addEventListener("click", handleDocumentInteraction, true);
    document.addEventListener("focusin", handleDocumentInteraction, true);
    return () => {
      document.removeEventListener("pointerdown", handleDocumentInteraction, true);
      document.removeEventListener("mousedown", handleDocumentInteraction, true);
      document.removeEventListener("click", handleDocumentInteraction, true);
      document.removeEventListener("focusin", handleDocumentInteraction, true);
    };
  }, [isOpen, onOpenChange]);
  const isMeterActive = isOpen || isPinnedOpen;
  const { onOpenUsage } = props;
  const openUsage = useMemo(
    () =>
      onOpenUsage
        ? () => {
            onOpenChange(false);
            onOpenUsage();
          }
        : undefined,
    [onOpenChange, onOpenUsage],
  );

  return (
    <Popover onOpenChange={onOpenChange} open={isOpen}>
      <PopoverTrigger
        openOnHover={!isPinnedOpen && !isHoverOpenSuppressed}
        delay={150}
        closeDelay={0}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              "group/context-meter inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none ring-1 ring-transparent transition-[background-color,box-shadow,color] duration-200 phone:max-sm:size-11",
              "hover:bg-muted/45 hover:text-foreground hover:ring-border/70 focus-visible:bg-muted/45 focus-visible:text-foreground focus-ring",
              isMeterActive && "bg-muted/45 text-foreground ring-border/70",
            )}
            aria-expanded={isOpen}
            aria-label={
              usageAriaLabel ? `${contextAriaLabel}, ${usageAriaLabel}` : contextAriaLabel
            }
            onClickCapture={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onTogglePinnedOpen();
            }}
            onPointerLeave={allowHoverOpen}
          >
            <span className="relative flex h-6 w-6 items-center justify-center">
              {rings.length > 0 ? (
                <svg
                  viewBox="0 0 24 24"
                  className="-rotate-90 absolute inset-0 h-full w-full transform-gpu"
                  aria-hidden="true"
                  data-usage-rings={rings.length}
                >
                  {ringPaceMarks.some((mark) => mark !== null) ? (
                    <defs>
                      {ringPaceMarks.map((mark, index) => {
                        if (!mark) return null;
                        const ringRadius = ringGeometry.radii[index]!;
                        const half = ringGeometry.strokeWidth / 2;
                        return (
                          <mask
                            key={rings[index]!.key}
                            id={`${paceMaskIdBase}-${index}`}
                            maskUnits="userSpaceOnUse"
                            x="-2"
                            y="-2"
                            width="28"
                            height="28"
                          >
                            <rect x="-2" y="-2" width="28" height="28" fill="#fff" />
                            <line
                              {...radialSegment(
                                mark.angle,
                                ringRadius - half - 0.5,
                                ringRadius + half + 0.5,
                              )}
                              stroke="#000"
                              strokeWidth={mark.cutWidth}
                            />
                          </mask>
                        );
                      })}
                    </defs>
                  ) : null}
                  {rings.map((ring, index) => {
                    const ringRadius = ringGeometry.radii[index]!;
                    const ringCircumference = 2 * Math.PI * ringRadius;
                    const ringPercent = Math.max(0, Math.min(100, ring.usedPercent));
                    const paceMark = ringPaceMarks[index] ?? null;
                    const paceMask = paceMark ? `url(#${paceMaskIdBase}-${index})` : undefined;
                    return (
                      <g
                        key={ring.key}
                        data-usage-ring={ring.key}
                        data-usage-ring-pace={paceMark ? "notch" : undefined}
                      >
                        <circle
                          mask={paceMask}
                          cx="12"
                          cy="12"
                          r={ringRadius}
                          fill="none"
                          stroke={USAGE_RING_TRACK}
                          strokeWidth={ringGeometry.strokeWidth}
                          className="transition-[stroke] duration-200 group-hover/context-meter:stroke-muted-foreground/35 group-focus-visible/context-meter:stroke-muted-foreground/35 motion-reduce:transition-none"
                        />
                        {/* An empty limit keeps a clean track: a round cap would draw a dot. */}
                        {ringPercent > 0 ? (
                          <circle
                            // A new size starts the fill fresh: easing from the old
                            // size's dash would run it past the new pace mark.
                            key={ringRadius}
                            cx="12"
                            cy="12"
                            r={ringRadius}
                            fill="none"
                            stroke={usageRingFill(ring)}
                            strokeWidth={ringGeometry.strokeWidth}
                            strokeLinecap="round"
                            strokeDasharray={ringCircumference}
                            strokeDashoffset={ringCircumference * (1 - ringPercent / 100)}
                            data-usage-ring-fill={ring.warning ? "warning" : "normal"}
                            mask={paceMask}
                            className="transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none"
                          />
                        ) : null}
                      </g>
                    );
                  })}
                  {showContextDot ? (
                    <circle
                      cx="12"
                      cy="12"
                      r={ringGeometry.dot}
                      fill="var(--color-primary)"
                      data-context-dot=""
                    />
                  ) : null}
                </svg>
              ) : (
                <>
                  <svg
                    viewBox="0 0 24 24"
                    className="-rotate-90 absolute inset-0 h-full w-full transform-gpu"
                    aria-hidden="true"
                  >
                    <circle
                      cx="12"
                      cy="12"
                      r={radius}
                      fill="none"
                      stroke="color-mix(in oklab, var(--color-muted) 70%, transparent)"
                      strokeWidth="3"
                      className="transition-[stroke] duration-200 group-hover/context-meter:stroke-muted-foreground/35 group-focus-visible/context-meter:stroke-muted-foreground/35 motion-reduce:transition-none"
                    />
                    {usage ? (
                      <circle
                        cx="12"
                        cy="12"
                        r={radius}
                        fill="none"
                        stroke="var(--color-primary)"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeDasharray={circumference}
                        strokeDashoffset={dashOffset}
                        className="transition-[stroke-dashoffset] duration-500 ease-out motion-reduce:transition-none"
                      />
                    ) : null}
                  </svg>
                  {usage ? (
                    <span className="relative flex h-[15px] w-[15px] items-center justify-center rounded-full bg-background font-medium text-[8px] text-muted-foreground">
                      {usage.usedPercentage !== null
                        ? Math.trunc(usage.usedPercentage)
                        : formatContextWindowTokens(usage.usedTokens)}
                    </span>
                  ) : null}
                </>
              )}
            </span>
          </button>
        }
      />
      <PopoverPopup
        ref={popupRef}
        tooltipStyle
        side="top"
        align="end"
        className="w-96 max-w-[calc(100vw-2rem)] px-3 py-2"
      >
        <div className="space-y-2 leading-tight">
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 font-medium text-[11px] text-muted-foreground uppercase tracking-[0.08em]">
              Context window
              {rings.length > 0 ? <UsageRingLegend count={rings.length} context /> : null}
            </div>
            <div className="flex min-w-0 items-center justify-between gap-2">
              {!usage ? (
                <div className="whitespace-nowrap text-xs font-medium text-foreground">
                  <span>No tokens used yet</span>
                  {contextWindowLabel ? (
                    <>
                      <span className="mx-1">⋅</span>
                      <span>{contextWindowLabel} window</span>
                    </>
                  ) : null}
                </div>
              ) : usage.maxTokens !== null && usedPercentage ? (
                <div className="whitespace-nowrap text-xs font-medium text-foreground">
                  <span>{usedPercentage}</span>
                  <span className="mx-1">⋅</span>
                  <span>{formatContextWindowTokens(usage.usedTokens)}</span>
                  <span>/</span>
                  <span>{formatContextWindowTokens(usage.maxTokens ?? null)} context used</span>
                </div>
              ) : (
                <div className="text-sm text-foreground">
                  {formatContextWindowTokens(usage.usedTokens)} tokens used so far
                </div>
              )}
              {hasContextCategories ? (
                <button
                  type="button"
                  aria-expanded={isBreakdownOpen}
                  aria-label="Show context breakdown"
                  onClick={() => setIsBreakdownOpen((open) => !open)}
                  className="-mr-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:outline-none"
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={cn("size-3.5 transition-transform", isBreakdownOpen && "rotate-180")}
                  />
                </button>
              ) : null}
            </div>
            {breakdownSegments.length > 0 ? (
              <div aria-hidden="true" className="flex h-1 overflow-hidden rounded-full bg-muted">
                {breakdownSegments.map((segment) => (
                  <div
                    key={segment.key}
                    data-context-segment={segment.name}
                    className={cn("h-full shrink-0 transition-[width]", segment.colorClassName)}
                    style={{ width: `${segment.percentage}%` }}
                  />
                ))}
              </div>
            ) : null}
            {hasContextCategories && isBreakdownOpen ? (
              <div className="space-y-1 pt-0.5">
                {breakdownSegments.map((segment) => (
                  <ContextBreakdownLegendRow
                    key={segment.key}
                    swatchClassName={segment.colorClassName}
                    name={segment.name}
                    tokens={segment.tokens}
                    percentage={segment.percentage}
                  />
                ))}
                <ContextBreakdownLegendRow
                  swatchClassName="bg-muted"
                  name="Free space"
                  tokens={freeSpace.tokens}
                  percentage={freeSpace.percentage}
                />
              </div>
            ) : null}
            {cachedInputDetail ? (
              <div className="flex min-w-0 items-baseline gap-2 text-xs">
                <span className="shrink-0 font-medium text-foreground">Cached input</span>
                <span className="min-w-0 text-muted-foreground">{cachedInputDetail}</span>
              </div>
            ) : null}
            {usage &&
            (usage.totalProcessedTokens ?? null) !== null &&
            (usage.totalProcessedTokens ?? 0) > usage.usedTokens ? (
              <div className="text-xs text-muted-foreground">
                Total processed: {formatContextWindowTokens(usage.totalProcessedTokens ?? null)}{" "}
                tokens
              </div>
            ) : null}
            {threadUsage && threadUsageSummary ? (
              <div className="space-y-1">
                {hasThreadUsageGroups ? (
                  <button
                    type="button"
                    aria-expanded={isThreadUsageOpen}
                    aria-label="Show thread usage breakdown"
                    onClick={() => setIsThreadUsageOpen((open) => !open)}
                    className="-mx-1.5 -my-0.5 flex w-[calc(100%+--spacing(3))] cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                  >
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="shrink-0 font-medium text-foreground">Thread usage</span>
                      <span className="min-w-0 truncate text-muted-foreground tabular-nums">
                        {threadUsageSummary}
                      </span>
                    </span>
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        isThreadUsageOpen && "rotate-180",
                      )}
                    />
                  </button>
                ) : (
                  <div className="flex min-w-0 items-baseline gap-2 text-xs">
                    <span className="shrink-0 font-medium text-foreground">Thread usage</span>
                    <span className="min-w-0 truncate text-muted-foreground tabular-nums">
                      {threadUsageSummary}
                    </span>
                  </div>
                )}
                {hasThreadUsageGroups && isThreadUsageOpen ? (
                  <div className="space-y-1 pt-0.5">
                    {threadUsage.groups.map((group, index) => {
                      const qualifiers = [group.reasoningEffort, group.speed]
                        .filter((part): part is string => Boolean(part))
                        .join(" · ");
                      const groupLabel = group.model
                        ? qualifiers
                          ? `${group.model} (${qualifiers})`
                          : group.model
                        : qualifiers || "Usage";
                      return (
                        <div
                          key={`${index}-${groupLabel}`}
                          className="flex min-w-0 items-baseline justify-between gap-2 text-xs leading-tight"
                        >
                          <span className="min-w-0 flex-1 truncate text-foreground/90">
                            {groupLabel}
                          </span>
                          <span className="shrink-0 text-muted-foreground tabular-nums">
                            {formatThreadUsageCredits(group.estimatedUsageCreditsMicros)}
                            {group.totalTokens !== undefined
                              ? ` ⋅ ${formatContextWindowTokens(group.totalTokens)}`
                              : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
            {usage?.compactsAutomatically || showCompactButton ? (
              <div className="flex min-w-0 items-center justify-between gap-3 text-xs text-muted-foreground">
                <span className="min-w-0">
                  {usage?.compactsAutomatically
                    ? "Automatically compacts its context when needed."
                    : "Manual context compaction is available."}
                </span>
                {showCompactButton ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          className={cn(
                            "inline-flex shrink-0",
                            compactButtonDisabled ? "cursor-default" : "cursor-pointer",
                          )}
                        >
                          <button
                            type="button"
                            disabled={compactButtonDisabled}
                            onClick={props.onCompactContext}
                            className={contextWindowActionButtonClassName}
                          >
                            {props.contextCompactInFlight ? "Compacting" : "Compact now"}
                          </button>
                        </span>
                      }
                    />
                    <TooltipPopup side="top" align="end" className="max-w-64">
                      {compactButtonTooltip}
                    </TooltipPopup>
                  </Tooltip>
                ) : null}
              </div>
            ) : null}
          </div>
          {accountUsage ? (
            <div className="flex flex-col gap-2 border-border/60 border-t pt-2">
              <div className="-mb-0.5 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
                {accountUsage.label}
              </div>
              {accountUsage.resetCredits ? (
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="shrink-0 font-medium text-foreground">Resets</span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {accountUsage.resetCredits.shortLabel}
                    <span className="mx-1" aria-hidden>
                      -
                    </span>
                    {accountUsage.resetCredits.detail}
                  </span>
                  {props.onResetAccountUsage &&
                  (accountUsage.resetCredits.availableCount > 0 ||
                    (accountUsage.resetCredits.bankedCount ?? 0) > 0) ? (
                    <button
                      type="button"
                      disabled={props.accountUsageResetInFlight === true}
                      onClick={props.onResetAccountUsage}
                      className={cn("relative", contextWindowActionButtonClassName)}
                      aria-label={
                        accountUsage.resetCredits.availableCount === 0
                          ? "View banked usage resets"
                          : accountUsage.resetCredits.expirationUrgency
                            ? "Reset usage (a reset expires soon)"
                            : undefined
                      }
                    >
                      {props.accountUsageResetInFlight
                        ? "Resetting"
                        : accountUsage.resetCredits.availableCount > 0
                          ? "Reset"
                          : "View resets"}
                      {accountUsage.resetCredits.expirationUrgency ? (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "-right-px -top-px absolute h-1.5 w-1.5 rounded-full ring-2 ring-popover",
                            accountUsage.resetCredits.expirationUrgency === "critical"
                              ? "bg-destructive"
                              : "bg-warning",
                          )}
                        />
                      ) : null}
                    </button>
                  ) : null}
                </div>
              ) : accountUsage.externalResets ? (
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="shrink-0 font-medium text-foreground">Resets</span>
                  <button
                    type="button"
                    onClick={() => openExternalUrl(accountUsage.externalResets!.url)}
                    className={contextWindowActionButtonClassName}
                  >
                    {accountUsage.externalResets.label}
                  </button>
                </div>
              ) : null}
              {(accountUsage.balances ?? []).map((balance) => (
                <AccountUsageBar
                  key={balance.key}
                  usageLabel={accountUsage.label}
                  rowLabel={balance.label}
                  detail={balance.detail}
                  usedPercent={0}
                  warning={false}
                  unlimited={true}
                  onOpen={openUsage}
                />
              ))}
              {accountUsage.spendControl ? (
                <AccountUsageBar
                  usageLabel={accountUsage.label}
                  rowLabel={accountUsage.spendControl.label}
                  detail={accountUsage.spendControl.detail}
                  usedPercent={accountUsage.spendControl.usedPercent}
                  warning={accountUsage.spendControl.warning}
                  unlimited={accountUsage.spendControl.unlimited}
                  onOpen={openUsage}
                  legend={ringLegend("spend-control")}
                />
              ) : null}
              {usageRings.applicableWindows.map((window) => (
                <AccountUsageBar
                  key={window.key}
                  usageLabel={accountUsage.label}
                  rowLabel={window.label}
                  detail={window.detail}
                  usedPercent={window.usedPercent}
                  warning={window.warning}
                  elapsedPercent={window.elapsedPercent}
                  paceDetail={window.paceDetail}
                  onOpen={openUsage}
                  legend={ringLegend(window.key)}
                />
              ))}
              {ringIndexByKey.has("account-limit") ? (
                <div className="flex min-w-0 items-center gap-1.5 font-medium text-destructive text-xs">
                  Limit reached
                  {ringLegend("account-limit")}
                </div>
              ) : null}
              {accountUsage.extraUsage ? (
                <AccountUsageBar
                  usageLabel={accountUsage.label}
                  rowLabel={accountUsage.extraUsage.label}
                  detail={accountUsage.extraUsage.detail}
                  usedPercent={accountUsage.extraUsage.usedPercent}
                  warning={accountUsage.extraUsage.warning}
                  unlimited={accountUsage.extraUsage.unlimited}
                  onOpen={openUsage}
                />
              ) : null}
              {accountUsage.notice ? (
                <div
                  className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 text-muted-foreground text-xs"
                  data-usage-notice={accountUsage.notice.signIn ? "sign-in" : "retrying"}
                >
                  <span className="min-w-0 flex-1 basis-40">{accountUsage.notice.text}</span>
                  {accountUsage.notice.signIn ? props.accountUsageSignIn : null}
                </div>
              ) : null}
              {usageRings.otherModelWindows.length > 0 ? (
                <div
                  className={cn(
                    "flex flex-col gap-1.5",
                    hasPrimaryAccountUsageContent && "mt-0.5 border-border/50 border-t pt-1.5",
                  )}
                  data-usage-other-models=""
                >
                  <div className="font-medium text-[11px] text-muted-foreground">
                    Not counted for {props.modelLabel || "this model"}
                  </div>
                  <div className="flex flex-col gap-2">
                    {usageRings.otherModelWindows.map((window) => (
                      <AccountUsageBar
                        key={window.key}
                        usageLabel={accountUsage.label}
                        rowLabel={window.label}
                        detail={window.detail}
                        usedPercent={window.usedPercent}
                        warning={window.warning}
                        elapsedPercent={window.elapsedPercent}
                        paceDetail={window.paceDetail}
                        onOpen={openUsage}
                        dimmed
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

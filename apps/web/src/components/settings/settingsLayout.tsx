import { placeById, type SettingsPlaceId } from "@threadlines/shared/appPlaces";
import { type SearchQuery, searchMatchRanges } from "@threadlines/shared/placeSearch";
import { ChevronRightIcon, Undo2Icon } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  createContext,
  type ReactNode,
  useContext,
  useId,
} from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { settingsNavItemForPath } from "./settingsNavigation";
import { type SettingsSectionPath } from "./settingsPaths";
import { glassPage } from "../../theme/glassPage";

/**
 * The quiet filled block that settings sections and lists of like items sit in
 * (docs/design/design-language.md). Rows inside separate themselves with
 * `SETTINGS_GROUP_ROW_CLASS`; secondary text inside steps up for contrast.
 */
export function SettingsGroup({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      data-slot="settings-group"
      className={cn("relative surface-group", className)}
    />
  );
}

/**
 * A row in a group: the inset hairline above every row but the first starts at
 * the row's text edge (14px) and runs to the group's right edge. Rows that
 * draw their own layout (plugin cells, agent rows) use this for the divider.
 */
export const SETTINGS_GROUP_ROW_CLASS =
  "relative not-first:before:pointer-events-none not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-3.5 not-first:before:h-px not-first:before:bg-group-divider";

/** A row that depends on the row above it: its text and its hairline start 36px in. */
const NESTED_ROW_CLASS = "ps-9 not-first:before:left-9";

/**
 * The page's title with optional page-wide actions on its line (plain, as
 * toolbar actions), and one line under it saying what the page holds. Title
 * and description come from the settings menu entry; pages outside the menu
 * pass their own. Below `md` the mobile header already names the page, so the
 * title hides.
 */
export function SettingsPageHeader({
  section,
  title,
  description,
  actions,
}: {
  readonly section?: SettingsSectionPath;
  readonly title?: string;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
}) {
  const navItem = section ? settingsNavItemForPath(section) : null;
  const resolvedTitle = title ?? navItem?.label;
  const resolvedDescription = description ?? navItem?.description;
  return (
    <header className="space-y-1 px-1">
      {resolvedTitle || actions ? (
        // Below `md` the title is hidden, so the line exists only for actions.
        <div
          className={cn(
            "items-center gap-3 desktop:min-h-7",
            actions ? "flex" : "hidden desktop:flex",
          )}
        >
          {resolvedTitle ? (
            <h1 className="hidden min-w-0 flex-1 truncate text-[22px] leading-7 font-semibold tracking-[-0.015em] text-foreground desktop:block">
              {resolvedTitle}
            </h1>
          ) : null}
          {actions ? (
            <div className="ms-auto flex shrink-0 items-center gap-1">{actions}</div>
          ) : null}
        </div>
      ) : null}
      {resolvedDescription ? (
        <p className="text-[13px] leading-[18px] text-muted-foreground">{resolvedDescription}</p>
      ) : null}
    </header>
  );
}

/**
 * A titled set of settings: the title (and an optional one-line description
 * and header action) above, the rows in a quiet group below. `bare` drops the
 * group for content that brings its own (a list split into several groups, a
 * grid of tiles).
 *
 * A section that is one of the app's places (`@threadlines/shared/appPlaces`)
 * passes `place`: its title comes from the catalog, so agents and the screen
 * use the same words, and `data-place` lets a place link find it. Unlike rows,
 * a section shows no description unless it passes one.
 *
 * `collapsible` folds the rows away behind the header: the whole header row
 * is one button (the title's, stretched over it), with Show or Hide and a
 * chevron at its right edge. Folded rows stay mounted, only hidden.
 */
export function SettingsSection({
  place,
  title,
  description,
  headerAction,
  bare = false,
  collapsible,
  children,
  className,
  contentClassName,
  ...sectionProps
}: ComponentPropsWithoutRef<"section"> & {
  place?: SettingsPlaceId;
  /** The place's title by default; pass one only where this surface words it differently. */
  title?: string | undefined;
  /** One line saying what this section is, for surfaces whose subject is not self-evident. */
  description?: ReactNode;
  /** An action on the whole section, drawn solid (Add agent, Browse catalog). */
  headerAction?: ReactNode;
  /** Render the content as is, without the group around it. */
  bare?: boolean;
  /** Folds the rows behind the header, which opens and closes them from anywhere on it. */
  collapsible?: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void };
  children: ReactNode;
  contentClassName?: string;
}) {
  const contentId = useId();
  const resolvedTitle = title ?? (place === undefined ? undefined : placeById(place).title);
  const hasHeader =
    resolvedTitle !== undefined || description !== undefined || headerAction !== undefined;
  const folded = collapsible !== undefined && !collapsible.open;
  const resolvedContentClassName = cn(contentClassName, folded && "hidden");
  return (
    <section {...sectionProps} data-place={place} className={cn("flex flex-col gap-2", className)}>
      {hasHeader ? (
        <div
          className={cn(
            "flex items-end justify-between gap-3 px-1",
            collapsible &&
              "group/fold relative -mx-1 rounded-md px-2 py-1 select-none has-focus-visible:ring-1 has-focus-visible:ring-focus-ring",
          )}
        >
          <div className="min-w-0 space-y-0.5">
            {resolvedTitle !== undefined ? (
              <h2 className="text-[15px] leading-5 font-semibold text-foreground">
                {collapsible ? (
                  <button
                    type="button"
                    aria-expanded={collapsible.open}
                    aria-controls={contentId}
                    onClick={() => collapsible.onOpenChange(!collapsible.open)}
                    className="cursor-pointer text-left outline-hidden after:absolute after:inset-0 after:rounded-md after:content-['']"
                  >
                    {resolvedTitle}
                  </button>
                ) : (
                  resolvedTitle
                )}
              </h2>
            ) : null}
            {description ? (
              <p className="text-[12.5px] leading-[18px] text-muted-foreground">{description}</p>
            ) : null}
          </div>
          {headerAction ? (
            <div
              className={cn(
                "flex shrink-0 items-center gap-1.5",
                collapsible && "relative ms-auto",
              )}
            >
              {headerAction}
            </div>
          ) : null}
          {collapsible ? (
            <span
              aria-hidden="true"
              className="flex h-5 shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors group-hover/fold:text-foreground"
            >
              {collapsible.open ? "Hide" : "Show"}
              <ChevronRightIcon
                className={cn(
                  "size-3 transition-transform motion-reduce:transition-none",
                  collapsible.open && "rotate-90",
                )}
              />
            </span>
          ) : null}
        </div>
      ) : null}
      {bare ? (
        <div id={contentId} className={cn("relative", resolvedContentClassName)}>
          {children}
        </div>
      ) : (
        <SettingsGroup id={contentId} className={resolvedContentClassName}>
          {children}
        </SettingsGroup>
      )}
    </section>
  );
}

/**
 * Set around one row in the settings search results: the row marks the
 * query in its catalog words and shows where it lives under its description
 * (`path`). `place` names the row it is for, so rows a result happens to
 * contain draw as usual; rows built from data leave it unset.
 */
export interface SettingsSearchRowInfo {
  readonly place: SettingsPlaceId | undefined;
  readonly query: SearchQuery;
  /** Whether the title holds the whole query; the description is marked only when it doesn't. */
  readonly inTitle: boolean;
  readonly path: ReactNode;
}

export const SettingsSearchRowContext = createContext<SettingsSearchRowInfo | null>(null);

/** `text` with the query's words marked, the way the command palette marks them. */
export function SearchHighlight({ text, query }: { text: string; query: SearchQuery }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { start, end } of searchMatchRanges(text, query)) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark key={start} className="thread-search-palette-match">
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/**
 * What a row says: a place's words, or its own for rows built from data (one
 * per provider, device or computer), whose section is the place.
 */
type SettingsRowWords =
  | {
      /** The app place this row is: its title, its description and `data-place`. */
      place: SettingsPlaceId;
      /** The place's title by default; pass one only where this surface words it differently. */
      title?: ReactNode;
      /** The place's `about` by default; pass live text (a status, the current choice). */
      description?: ReactNode;
    }
  | { place?: undefined; title: ReactNode; description: ReactNode };

/**
 * One setting in a group: title and description on the left, its control on
 * the right, and anything it opens (`children`) below.
 */
export function SettingsRow({
  place,
  title,
  badge,
  description,
  status,
  resetAction,
  control,
  nested = false,
  inactive = false,
  includePlaceAnchor = true,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> &
  SettingsRowWords & {
    badge?: ReactNode;
    status?: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
    /** Depends on the row above it, so it sits indented under that row. */
    nested?: boolean;
    /**
     * The row it depends on is off, so its title reads muted. The description
     * stays full strength: it says why the control is off.
     */
    inactive?: boolean;
    /** Set false when the same row renders on multiple cards so only one carries `data-place`. */
    includePlaceAnchor?: boolean;
    children?: ReactNode;
  }) {
  const words = place === undefined ? null : placeById(place);
  const searchInfo = useContext(SettingsSearchRowContext);
  const search = searchInfo?.place === place ? searchInfo : null;
  const shownTitle =
    title ??
    (search && words ? <SearchHighlight text={words.title} query={search.query} /> : words?.title);
  const shownDescription =
    description ??
    (search && words && !search.inTitle ? (
      <SearchHighlight text={words.about} query={search.query} />
    ) : (
      words?.about
    ));
  return (
    <div
      {...rowProps}
      data-place={includePlaceAnchor ? place : undefined}
      className={cn(
        SETTINGS_GROUP_ROW_CLASS,
        "px-3.5",
        nested && NESTED_ROW_CLASS,
        children ? "pt-2.5 pb-0" : "py-2.5",
        className,
      )}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3
              className={cn(
                "text-[13.5px] leading-[19px] font-medium",
                inactive ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {shownTitle}
            </h3>
            {badge}
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
              {resetAction}
            </span>
          </div>
          <p className="text-[12.5px] leading-[18px] text-muted-foreground">{shownDescription}</p>
          {status ? <div className="pt-0.5 text-[11px] text-muted-foreground">{status}</div> : null}
          {search ? search.path : null}
        </div>
        {control ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function SettingResetButton({
  label,
  tooltip = "Reset to default",
  ariaLabel,
  onClick,
}: {
  label: string;
  tooltip?: string;
  ariaLabel?: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={ariaLabel ?? `Reset ${label} to default`}
            className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The scrolling page every settings tab renders into: a 720px column, or 960px
 * for pages built around wide lists (Plugins & Skills, Instructions,
 * Keybindings). Under a theme with art it is glass: the art shows around the
 * column, frosted behind it (backdropZones.ts reads the two markers).
 */
export function SettingsPageContainer({
  children,
  wide = false,
  className,
  placeScopeClick,
}: {
  children: ReactNode;
  wide?: boolean;
  className?: string;
  placeScopeClick?: string;
}) {
  return (
    <div
      {...glassPage.content}
      data-place-scope-click={placeScopeClick}
      className="page-gutters flex-1 overflow-y-auto pt-5 pb-8 [--side-gutter:--spacing(4)] sm:pt-8 sm:pb-12 sm:[--side-gutter:--spacing(8)]"
    >
      <div
        {...glassPage.column}
        className={cn(
          "mx-auto flex w-full flex-col gap-7",
          wide ? "max-w-[960px]" : "max-w-[720px]",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

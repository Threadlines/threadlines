import { ChevronsUpDownIcon, FolderIcon, FolderPlusIcon } from "lucide-react";
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "../../lib/utils";
import { whenIdle } from "../../lib/whenIdle";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { findScopedEnvironment, InboxViewButton } from "./InboxViewButton";
import type { ProjectScopeMenuProps } from "./ProjectScopeMenu";
import { SIDEBAR_LIST_FIELD_CLASS } from "./sidebarListField";

/** How many picked projects the button draws an icon for. */
const BUTTON_FAVICON_LIMIT = 3;

/**
 * What the button calls the picked projects: their names while two fit, a
 * count past that -- at sidebar widths a third name is only ever an ellipsis.
 */
function describeScopedProjects(projects: readonly SidebarProjectSnapshot[]): string {
  return projects.length <= 2
    ? projects.map((project) => project.displayName).join(", ")
    : `${projects.length} projects`;
}

/** The picked projects that still exist, in the order they were picked. */
export function findScopedProjects(
  projectByKey: ReadonlyMap<string, SidebarProjectSnapshot>,
  scopedProjectKeys: readonly string[],
): SidebarProjectSnapshot[] {
  return scopedProjectKeys.flatMap((key) => {
    const project = projectByKey.get(key);
    return project ? [project] : [];
  });
}

/** The project button, drawn at startup without its menu (ProjectScopeMenu.tsx). */
export function ProjectScopeButton({
  scopedProjects,
  className,
  children: _children,
  ...buttonProps
}: React.ComponentProps<"button"> & {
  readonly scopedProjects: readonly SidebarProjectSnapshot[];
}) {
  return (
    <button
      type="button"
      aria-haspopup="menu"
      data-testid="inbox-scope-trigger"
      {...buttonProps}
      // The same quiet surface as the search bar above it (paired
      // chevrons say it is a picker), unlike the flat icon buttons beside it.
      className={cn(SIDEBAR_LIST_FIELD_CLASS, "flex-1 text-xs", className)}
    >
      {scopedProjects.length > 0 ? (
        // Side by side rather than overlapped: a project icon is a logo,
        // and a stack would clip all but the first.
        <span className="flex shrink-0 items-center gap-0.5">
          {scopedProjects.slice(0, BUTTON_FAVICON_LIMIT).map((project) => (
            <ProjectFavicon
              key={project.projectKey}
              cwd={project.cwd}
              environmentId={project.environmentId}
              name={project.displayName}
              className="size-3.5 shrink-0"
            />
          ))}
        </span>
      ) : (
        <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
      )}
      {/* Projects only: the View button beside it says when a computer
          or the rooms filter narrows the list too. */}
      <span data-testid="inbox-scope-label" className="min-w-0 flex-1 truncate text-left">
        {scopedProjects.length > 0 ? describeScopedProjects(scopedProjects) : "All projects"}
      </span>
      <ChevronsUpDownIcon className="size-3 shrink-0 text-muted-foreground/60" />
    </button>
  );
}

type ScopeMenu = typeof import("./ProjectScopeMenu").ProjectScopeMenu;

/** Kept once fetched, so a sidebar drawn again has its menus from the start. */
let fetchedMenu: ScopeMenu | null = null;

const fetchMenu = async (): Promise<ScopeMenu> =>
  (fetchedMenu ??= (await import("./ProjectScopeMenu")).ProjectScopeMenu);

/** Waits out a press: a button replaced under a finger loses the click it is about to make. */
async function whenReleased(buttons: ReadonlyArray<HTMLButtonElement | null>): Promise<void> {
  while (buttons.some((button) => button?.matches(":active"))) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/**
 * The line of controls over the thread list: what it is narrowed to, how it is
 * shown, and Add project.
 *
 * Startup draws the buttons only. The menus behind them bring the app's whole
 * menu code, so they are fetched once the sidebar is on screen, or at the first
 * press, which opens its menu as soon as the code is in. Importing
 * ProjectScopeMenu.tsx from here for more than its types puts about 41 KB back
 * into startup.
 */
export const ProjectScopeBar = memo(function ProjectScopeBar(
  props: Omit<ProjectScopeMenuProps, "controlsRow" | "projectButton" | "viewButton">,
) {
  const [controlsRow, setControlsRow] = useState<HTMLDivElement | null>(null);
  const [Menu, setMenu] = useState<ScopeMenu | null>(() => fetchedMenu);
  const [failure, setFailure] = useState<{ readonly error: unknown } | null>(null);
  // The plain buttons first, then the ones that take their place.
  const projectButton = useRef<HTMLButtonElement | null>(null);
  const viewButton = useRef<HTMLButtonElement | null>(null);
  const heldPress = useRef<{
    readonly button: React.RefObject<HTMLButtonElement | null>;
    readonly event: Event;
  } | null>(null);

  /** Puts the buttons that have menus in, with the focus and the press the plain ones got. */
  const showMenu = useCallback(async () => {
    const Component = await fetchMenu();
    const buttons = [projectButton, viewButton];
    await whenReleased(buttons.map((button) => button.current));
    const focused = buttons.find(
      (button) => button.current !== null && button.current === document.activeElement,
    );
    flushSync(() => setMenu(() => Component));
    const press = heldPress.current;
    heldPress.current = null;
    // Safari doesn't focus a button it clicks, and a menu gives focus back on closing.
    const button = (press?.button ?? focused)?.current;
    button?.focus();
    if (press) button?.dispatchEvent(press.event);
  }, []);

  const hasMenu = Menu !== null;
  useEffect(() => {
    if (hasMenu) return;
    // Offline, say: the buttons stay, and a press asks again.
    return whenIdle(() => void showMenu().catch(() => {}));
  }, [hasMenu, showMenu]);

  /** Keeps a press for the button that has a menu, and fetches it. */
  const holdPress = (event: React.UIEvent) => {
    event.preventDefault();
    const button = event.currentTarget === viewButton.current ? viewButton : projectButton;
    const { nativeEvent } = event;
    const EventType = nativeEvent.constructor as new (type: string, init: EventInit) => Event;
    heldPress.current = { button, event: new EventType(nativeEvent.type, nativeEvent) };
    void showMenu().catch((error: unknown) => setFailure({ error }));
  };
  const holdArrowPress = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") holdPress(event);
  };

  // As when any part the user asked for can't load: the error screen reloads.
  if (failure) throw failure.error;

  const scopedProjects = findScopedProjects(props.projectByKey, props.scopedProjectKeys);

  return (
    <div className="px-3 pt-2 pb-2">
      <div ref={setControlsRow} className="flex items-center gap-1">
        {Menu ? (
          <Menu
            {...props}
            controlsRow={controlsRow}
            projectButton={projectButton}
            viewButton={viewButton}
          />
        ) : (
          <>
            <ProjectScopeButton
              ref={projectButton}
              scopedProjects={scopedProjects}
              onClick={holdPress}
              onKeyDown={holdArrowPress}
              onContextMenu={scopedProjects.length === 1 ? holdPress : undefined}
            />
            <InboxViewButton
              ref={viewButton}
              scopedEnvironment={findScopedEnvironment(
                props.environmentOptions,
                props.scopedEnvironmentId,
              )}
              roomsOnly={props.roomsOnly === true}
              onClick={holdPress}
              onKeyDown={holdArrowPress}
            />
          </>
        )}
        <Tooltip>
          <TooltipTrigger
            delay={0}
            render={
              <button
                type="button"
                aria-label="Add project"
                data-testid="sidebar-add-project-trigger"
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-ring phone:size-8"
                onClick={(event) => props.onAddProject(event.currentTarget)}
              />
            }
          >
            <FolderPlusIcon className="size-3.5 phone:size-4" />
          </TooltipTrigger>
          <TooltipPopup side="bottom">Add project</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
});

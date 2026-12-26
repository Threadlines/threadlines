import type { EditorId, EnvironmentId, ResolvedKeybindingsConfig } from "@threadlines/contracts";
import { memo, useCallback, useEffect, useMemo } from "react";
import { ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { isOpenFavoriteEditorShortcut, shortcutLabelForCommand } from "../../keybindings";
import { usePreferredEditor } from "../../editorPreferences";
import { useWindowDragMenu } from "../../hooks/useWindowDragPress";
import { editorLabel } from "../../editorLabels";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { LazyProjectCrumbMenuItems } from "./chatLazyParts";
import { ProjectFavicon } from "../ProjectFavicon";
import { readLocalApi } from "~/localApi";
import { isKeyboardOwnedByDialog } from "~/commands/shortcutBlock";
import { useCommandHandlers } from "~/commands/commandHandlers";

/**
 * The project crumb in the chat header, and everything that acts on the
 * folder the thread works in: open it in an installed editor or reveal it in
 * the file manager, copy its path, and pick the default editor the
 * open-favorite shortcut launches. A thread working in a worktree names that
 * worktree at the top, and offers the same actions for the project's own
 * folder one level down under "Main project". Owns the shortcut, which always
 * opens the thread's folder, so it stays mounted wherever a crumb could be,
 * including the phone layout that hides the crumb itself.
 */
export const ProjectCrumbMenu = memo(function ProjectCrumbMenu({
  projectName,
  isGeneralChat = false,
  environmentId,
  projectCwd,
  cwd,
  checkoutBranch,
  canOpenInEditor,
  keybindings,
  availableEditors,
}: {
  projectName: string;
  isGeneralChat?: boolean | undefined;
  environmentId: EnvironmentId;
  /** The project's own folder, which its icon is read from. Not the worktree:
   *  the sidebar asks by this folder too, so the two always show the same icon. */
  projectCwd: string;
  /** The folder the thread works in: its worktree when it has one. */
  cwd: string;
  /** The branch checked out in `cwd`, which names a worktree in the menu. */
  checkoutBranch: string | null;
  /** Editors run on the machine hosting the server, so only the primary
   *  environment can launch them; elsewhere the menu only copies the path. */
  canOpenInEditor: boolean;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
}) {
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(availableEditors);
  const openFavoriteShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "editor.openFavorite"),
    [keybindings],
  );

  const openIn = useCallback((path: string, editor: EditorId) => {
    const api = readLocalApi();
    if (!api) return;
    void api.shell.openInEditor(path, editor);
  }, []);

  // Open in editor from the palette: what its shortcut does, where it would act.
  const preferredEditorLabel = preferredEditor ? editorLabel(preferredEditor) : null;
  useCommandHandlers({
    "editor.openFavorite": canOpenInEditor &&
      preferredEditor !== null &&
      preferredEditorLabel !== null && {
        title: `Open in ${preferredEditorLabel}`,
        keywords: [preferredEditorLabel],
        run: () => {
          if (readLocalApi()) openIn(cwd, preferredEditor);
        },
      },
  });

  useEffect(() => {
    if (!canOpenInEditor) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (isKeyboardOwnedByDialog() || !isOpenFavoriteEditorShortcut(event, keybindings)) return;
      if (!preferredEditor || !readLocalApi()) return;
      event.preventDefault();
      openIn(cwd, preferredEditor);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [canOpenInEditor, cwd, keybindings, openIn, preferredEditor]);

  // In the desktop app, press and drag moves the window instead.
  const dragMenu = useWindowDragMenu();

  return (
    <Menu open={dragMenu.open} onOpenChange={dragMenu.onOpenChange}>
      <MenuTrigger
        render={
          <button
            {...(dragMenu.triggerProps ?? {})}
            type="button"
            className="-ms-1 inline-flex min-w-0 max-w-48 items-center gap-0.5 rounded-md px-1 py-0.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground"
            aria-label={
              isGeneralChat ? `${projectName}, folder options` : `${projectName}, project options`
            }
            title={projectName}
          />
        }
      >
        {isGeneralChat ? (
          <MessagesSquareIcon aria-hidden="true" className="me-1 size-3.5 shrink-0" />
        ) : (
          <ProjectFavicon
            environmentId={environmentId}
            cwd={projectCwd}
            name={projectName}
            className="me-1"
          />
        )}
        <span className="truncate">{projectName}</span>
        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="start" className="min-w-56">
        <LazyProjectCrumbMenuItems
          projectCwd={projectCwd}
          cwd={cwd}
          checkoutBranch={checkoutBranch}
          canOpenInEditor={canOpenInEditor}
          availableEditors={availableEditors}
          preferredEditor={preferredEditor}
          onPreferredEditorChange={setPreferredEditor}
          openFavoriteShortcutLabel={openFavoriteShortcutLabel}
          onOpenIn={openIn}
        />
      </MenuPopup>
    </Menu>
  );
});

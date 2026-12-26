import type { EditorId } from "@threadlines/contracts";
import { areFilesystemPathsEqual, shortenHomePath } from "@threadlines/shared/path";
import { threadWorkingCwdLabel } from "@threadlines/shared/threadCwd";
import { CopyIcon, FolderGit2Icon } from "lucide-react";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../ui/menu";
import { copyWithNotice } from "../ui/copyWithNotice";
import {
  EditorOpenRadioGroup,
  editorOpenActionLabel,
  useEditorOpenOptions,
} from "../EditorOpenOptions";

/** What ProjectCrumbMenu opens. A chunk of its own (chatLazyParts), icons and all. */
export function ProjectCrumbMenuItems({
  projectCwd,
  cwd,
  checkoutBranch,
  canOpenInEditor,
  availableEditors,
  preferredEditor,
  onPreferredEditorChange,
  openFavoriteShortcutLabel,
  onOpenIn,
}: {
  projectCwd: string;
  cwd: string;
  checkoutBranch: string | null;
  canOpenInEditor: boolean;
  availableEditors: ReadonlyArray<EditorId>;
  preferredEditor: EditorId | null;
  onPreferredEditorChange: (editor: EditorId) => void;
  openFavoriteShortcutLabel: string | null;
  onOpenIn: (path: string, editor: EditorId) => void;
}) {
  const options = useEditorOpenOptions(availableEditors);
  const inWorktree = !areFilesystemPathsEqual(cwd, projectCwd);
  const offersDefaultEditor = canOpenInEditor && options.length > 0;

  /** Every editor, then Copy path, aimed at `path`. Only the thread's own
   *  folder shows the shortcut, since that is the one it opens. */
  const folderItems = (path: string, shortcutLabel: string | null) => (
    <>
      {canOpenInEditor ? (
        options.length === 0 ? (
          <MenuItem disabled>No installed editors found</MenuItem>
        ) : (
          options.map((option) => (
            <MenuItem key={option.value} onClick={() => onOpenIn(path, option.value)}>
              <option.Icon aria-hidden="true" className="text-muted-foreground" />
              {editorOpenActionLabel(option)}
              {option.value === preferredEditor && shortcutLabel ? (
                <MenuShortcut>{shortcutLabel}</MenuShortcut>
              ) : null}
            </MenuItem>
          ))
        )
      ) : null}
      <MenuItem onClick={() => void copyWithNotice(path, "path")}>
        <CopyIcon aria-hidden="true" className="text-muted-foreground" />
        Copy path
      </MenuItem>
    </>
  );

  return (
    <>
      {inWorktree ? (
        <MenuGroup>
          <MenuGroupLabel className="flex min-w-0 items-center gap-1.5">
            <FolderGit2Icon aria-hidden="true" className="size-3.5 shrink-0" />
            Worktree{" "}
            <span className="min-w-0 truncate font-mono font-normal">
              {checkoutBranch ?? threadWorkingCwdLabel(cwd)}
            </span>
          </MenuGroupLabel>
          {folderItems(cwd, openFavoriteShortcutLabel)}
        </MenuGroup>
      ) : (
        folderItems(cwd, openFavoriteShortcutLabel)
      )}
      {inWorktree || offersDefaultEditor ? <MenuSeparator /> : null}
      {inWorktree ? (
        <MenuSub>
          <MenuSubTrigger>Main project</MenuSubTrigger>
          <MenuSubPopup className="min-w-52">
            <MenuGroup>
              <MenuGroupLabel
                className="max-w-72 truncate font-mono font-normal"
                title={projectCwd}
              >
                {shortenHomePath(projectCwd)}
              </MenuGroupLabel>
              {folderItems(projectCwd, null)}
            </MenuGroup>
          </MenuSubPopup>
        </MenuSub>
      ) : null}
      {offersDefaultEditor ? (
        <>
          {/* Picking here only changes what the shortcut opens; it launches
                nothing. */}
          <MenuSub>
            <MenuSubTrigger>
              {openFavoriteShortcutLabel
                ? `Default for ${openFavoriteShortcutLabel}`
                : "Default editor"}
            </MenuSubTrigger>
            <MenuSubPopup>
              <EditorOpenRadioGroup
                options={options}
                preferredEditor={preferredEditor}
                onSelect={onPreferredEditorChange}
              />
            </MenuSubPopup>
          </MenuSub>
        </>
      ) : null}
    </>
  );
}

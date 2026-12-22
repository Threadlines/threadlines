import type { SelectedLineRange } from "@pierre/diffs";
import { getFiletypeFromFileName, preloadHighlighter } from "@pierre/diffs";
import { File as PierreFile } from "@pierre/diffs/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ProjectEntry,
  ProjectFileOriginal,
  ScopedThreadRef,
  ProjectTextFileContent,
} from "@threadlines/contracts";
import {
  ChevronDown,
  ChevronDownIcon,
  ChevronRight,
  CodeIcon,
  FileImage,
  FileWarning,
  FileX,
  ImageIcon,
  FolderClosedIcon,
  FolderTree,
  MessageSquarePlus,
  PencilLine,
  SearchIcon,
  TextWrapIcon,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { EditorId } from "@threadlines/contracts";
import { readLocalApi } from "../../localApi";
import { isEditableEventTarget } from "~/lib/editableTarget";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import { usePreferredEditor } from "../../editorPreferences";
import { useServerAvailableEditors } from "../../rpc/serverState";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  isOutsideViewerPath,
  useFileViewerStore,
  type FileViewerContext,
} from "../../fileViewerStore";
import { inferHomeFromCwd } from "../../terminal-links";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { useTheme } from "../../hooks/useTheme";
import { FileEditorPane } from "./FileEditorPane";
import { classifyMediaPath } from "@threadlines/shared/media";

import { FileViewerMedia } from "./FileViewerMedia";
import { FileViewerPdf } from "./FileViewerPdf";
import { resolveFileConflict, restoreFileOriginal } from "./fileEditorSaveCoordinator";
import type { RevealLineNotice } from "./FileViewerOverlay.logic";
import {
  countRenderableTextLines,
  findRenderedPierreLineElement,
  formatRevealLineNoticeLabel,
  formatSelectedLineRangeLabel,
  isPrintableKeydown,
  isTypeToEditKeydown,
  lineEndCharacter,
  resolveCoarseLineSelection,
  resolveDoubleClickEditTarget,
  resolveRevealLineTarget,
} from "./FileViewerOverlay.logic";
import { formatFileSelectionLineRange, sliceFileSelection } from "../../lib/fileSelectionContext";
import { fnv1a32 } from "../../lib/diffRendering";
import "../../theme/attachPierreCodeThemes";
import { useCodeThemeName } from "../../theme/codeTheme";
import { DIFF_PANEL_UNSAFE_CSS } from "../DiffPanel.styles";

/**
 * Diff-panel tones plus hover affordances for selectable lines. Pierre marks
 * the hovered row's cells with `data-hovered` (it does not use CSS :hover)
 * and rows paint through the `--diffs-line-bg` variable; plain file lines
 * ship with no hovered rule, so we supply one: DIFF_TINT.rowHover, which
 * code colors are fitted against (shared themes/codeColors.ts).
 */
export const FILE_VIEWER_UNSAFE_CSS = `${DIFF_PANEL_UNSAFE_CSS}
@media (pointer: fine) {
  /* Selected lines are excluded: their own hovered tint below deepens
     the selection instead, so hovering never erases it. */
  [data-file]
    [data-hovered]:is([data-line], [data-column-number], [data-gutter-buffer]):not(
      [data-selected-line]
    ) {
    --diffs-line-bg: color-mix(
      in srgb,
      var(--diffs-bg) ${100 - DIFF_TINT.rowHover}%,
      var(--foreground)
    ) !important;
  }
}
/* Selected lines (a line number clicked, a chat reference): a tint toward the
   accent, DIFF_TINT.selected, which code colors are fitted against. */
[data-file] :is([data-line], [data-column-number], [data-gutter-buffer])[data-selected-line] {
  --diffs-line-bg: color-mix(
    in srgb,
    var(--diffs-bg) ${100 - DIFF_TINT.selected}%,
    var(--primary)
  ) !important;
}
@media (pointer: fine) {
  [data-file]
    :is([data-line], [data-column-number], [data-gutter-buffer])[data-selected-line][data-hovered] {
    --diffs-line-bg: color-mix(
      in srgb,
      var(--diffs-bg) ${100 - DIFF_TINT.selectedHover}%,
      var(--primary)
    ) !important;
  }
}
[data-file] [data-column-number] {
  cursor: pointer;
}
/* Line numbers are the selection control: brighten the hovered number and
   ease background changes so hover and selection read as one motion. */
[data-file] [data-column-number][data-hovered]:not([data-selected-line]) {
  color: var(--diffs-fg) !important;
}
[data-file] :is([data-line], [data-column-number]) {
  transition: background-color 100ms ease-out, color 100ms ease-out;
}
`;
import { DIFF_TINT } from "@threadlines/shared/themeCodeColors";
import {
  projectListEntriesQueryOptions,
  projectReadFileQueryOptions,
  projectSearchEntriesQueryOptions,
} from "../../lib/projectReactQuery";
import { VscodeEntryIcon } from "../chat/VscodeEntryIcon";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import {
  EditorOpenRadioGroup,
  editorLabel,
  editorOpenActionLabel,
  useEditorOpenOptions,
} from "../EditorOpenOptions";
import {
  type FileActionTarget,
  fileActionMenuItems,
  readFileActionLaunchers,
  runFileAction,
} from "../fileActionsMenu";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Group } from "../ui/group";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Skeleton } from "../ui/skeleton";
import { Toggle } from "../ui/toggle";
import { openExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { usePinchToExpand } from "../chat/usePinchToExpand";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";

interface FileTreeNode {
  entry: ProjectEntry;
  children: FileTreeNode[];
}

function buildFileTree(entries: ReadonlyArray<ProjectEntry>): FileTreeNode[] {
  const nodesByPath = new Map<string, FileTreeNode>();
  for (const entry of entries) {
    nodesByPath.set(entry.path, { entry, children: [] });
  }
  const roots: FileTreeNode[] = [];
  for (const node of nodesByPath.values()) {
    const parent = node.entry.parentPath ? nodesByPath.get(node.entry.parentPath) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortNodes = (nodes: FileTreeNode[]) => {
    nodes.sort((left, right) => {
      if (left.entry.kind !== right.entry.kind) {
        return left.entry.kind === "directory" ? -1 : 1;
      }
      return left.entry.path.localeCompare(right.entry.path);
    });
    for (const node of nodes) {
      sortNodes(node.children);
    }
  };
  sortNodes(roots);
  return roots;
}

function basenameOf(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function workspaceAbsolutePath(cwd: string, path: string): string {
  return isOutsideViewerPath(path) ? path : `${cwd.replace(/[/\\]+$/, "")}/${path}`;
}

/** A viewer path for people: outside the project, the home folder reads as `~`. */
function displayViewerPath(path: string, cwd: string): string {
  if (!isOutsideViewerPath(path)) return path;
  const home = inferHomeFromCwd(cwd)?.replaceAll("\\", "/");
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const SVG_FILE_PATTERN = /\.svg$/i;

/** Why the Edit button is off for a file, in the words its tooltip uses. */
function editBlockReason(editBlock: ProjectTextFileContent["editBlock"]): string | null {
  switch (editBlock) {
    case "read-only":
      return "This file is read-only on disk";
    case "encoding":
      return "This file isn't UTF-8 text, so saving it here could garble it";
    default:
      return null;
  }
}

/** A project file as the shared file actions see it. */
function viewerFileTarget(cwd: string, path: string): FileActionTarget {
  return {
    path: workspaceAbsolutePath(cwd, path),
    kind: "file",
    relativePath: isOutsideViewerPath(path) ? null : path,
    workspaceRoot: cwd,
  };
}

function openPathInEditor(cwd: string, path: string, editor: EditorId): void {
  const api = readLocalApi();
  if (!api) {
    return;
  }
  void api.shell
    .openInEditor(workspaceAbsolutePath(cwd, path), editor, cwd)
    .catch((error: unknown) => {
      toastManager.add(
        failureNotice({
          title: "Couldn't open the file in another app",
          error,
        }),
      );
    });
}

function ancestorsOf(path: string): string[] {
  const segments = path.split("/");
  const ancestors: string[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    ancestors.push(segments.slice(0, index).join("/"));
  }
  return ancestors;
}

function scrollElementToContainerCenter(container: HTMLElement, element: HTMLElement): void {
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const targetTop =
    elementRect.top - containerRect.top + container.scrollTop - container.clientHeight / 2;
  container.scrollTop = Math.max(0, targetTop + elementRect.height / 2);
}

const TreeRow = memo(function TreeRow({
  node,
  depth,
  expandedPaths,
  activePath,
  theme,
  onToggleDirectory,
  onOpenFile,
  onPinFile,
  onFileContextMenu,
}: {
  node: FileTreeNode;
  depth: number;
  expandedPaths: ReadonlySet<string>;
  activePath: string | null;
  theme: "light" | "dark";
  onToggleDirectory: (path: string) => void;
  onOpenFile: (path: string) => void;
  /** Double-click: promote the (already preview-opened) file to a permanent tab. */
  onPinFile: (path: string) => void;
  onFileContextMenu: (event: React.MouseEvent, path: string) => void;
}) {
  const isDirectory = node.entry.kind === "directory";
  const isExpanded = isDirectory && expandedPaths.has(node.entry.path);
  const isActive = node.entry.path === activePath;
  return (
    <>
      <button
        type="button"
        data-file-viewer-tree-path={node.entry.path}
        className={cn(
          "flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent py-1 pr-2 text-left text-xs text-foreground/85 transition-colors hover:bg-foreground/8 pointer-coarse:py-2 pointer-coarse:text-sm",
          isActive && "bg-foreground/10 text-foreground",
        )}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        onClick={() =>
          isDirectory ? onToggleDirectory(node.entry.path) : onOpenFile(node.entry.path)
        }
        onDoubleClick={isDirectory ? undefined : () => onPinFile(node.entry.path)}
        onContextMenu={
          isDirectory ? undefined : (event) => onFileContextMenu(event, node.entry.path)
        }
      >
        {isDirectory ? (
          isExpanded ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" />
          )
        ) : (
          <span className="w-3 shrink-0" />
        )}
        <VscodeEntryIcon
          pathValue={node.entry.path}
          kind={node.entry.kind}
          theme={theme}
          className="size-3.5 shrink-0"
        />
        <span className="truncate">{basenameOf(node.entry.path)}</span>
      </button>
      {isDirectory && isExpanded
        ? node.children.map((child) => (
            <TreeRow
              key={child.entry.path}
              node={child}
              depth={depth + 1}
              expandedPaths={expandedPaths}
              activePath={activePath}
              theme={theme}
              onToggleDirectory={onToggleDirectory}
              onOpenFile={onOpenFile}
              onPinFile={onPinFile}
              onFileContextMenu={onFileContextMenu}
            />
          ))
        : null}
    </>
  );
});

const FILE_VIEWER_SEARCH_LIMIT = 60;
const FILE_TREE_SKELETON_ROWS = [
  { id: "root-source", depth: 0, width: "w-28" },
  { id: "source-component", depth: 1, width: "w-36" },
  { id: "source-lib", depth: 1, width: "w-24" },
  { id: "root-tests", depth: 0, width: "w-32" },
  { id: "tests-browser", depth: 1, width: "w-40" },
  { id: "browser-first", depth: 2, width: "w-28" },
  { id: "browser-second", depth: 2, width: "w-44" },
  { id: "root-config", depth: 0, width: "w-24" },
] as const;
const FILE_CODE_SKELETON_ROWS = [
  { id: "line-1", width: "w-8/12" },
  { id: "line-2", width: "w-11/12" },
  { id: "line-3", width: "w-7/12" },
  { id: "line-4", width: "w-10/12" },
  { id: "line-5", width: "w-9/12" },
  { id: "line-6", width: "w-6/12" },
  { id: "line-7", width: "w-11/12" },
  { id: "line-8", width: "w-8/12" },
] as const;

function FileTreeSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading project files"
      data-testid="file-viewer-tree-skeleton"
      className="space-y-0.5 px-2 py-1"
    >
      {FILE_TREE_SKELETON_ROWS.map((row) => (
        <div
          key={row.id}
          className="flex h-6 items-center gap-1.5 pointer-coarse:h-9"
          style={{ paddingLeft: `${row.depth * 14}px` }}
        >
          <Skeleton className="size-3 shrink-0 rounded-sm" />
          <Skeleton className="size-3.5 shrink-0 rounded-sm" />
          <Skeleton className={cn("h-3 rounded-full", row.width)} />
        </div>
      ))}
    </div>
  );
}

function FileCodeSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      data-testid="file-viewer-code-skeleton"
      className="h-full min-w-[28rem] px-3 py-3 font-mono text-xs"
    >
      <div className="space-y-2">
        {FILE_CODE_SKELETON_ROWS.map((row) => (
          <div key={row.id} className="grid grid-cols-[2.25rem_minmax(0,1fr)] items-center gap-3">
            <Skeleton className="h-3 w-7 rounded-full" />
            <Skeleton className={cn("h-3 rounded-full", row.width)} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Files outside the project that are open in tabs, listed above the project's
 * own tree so you can flip back to them.
 */
function OutsideFilesGroup({
  cwd,
  paths,
  activePath,
  theme,
  onOpen,
  onContextMenu,
}: {
  cwd: string;
  paths: ReadonlyArray<string>;
  activePath: string | null;
  theme: "light" | "dark";
  onOpen: (path: string) => void;
  onContextMenu: (event: React.MouseEvent, path: string) => void;
}) {
  return (
    <div className="mb-1 border-b border-border/60 pb-1">
      <p className="px-3 pb-0.5 pt-1 text-[11px] text-muted-foreground">Outside this project</p>
      {paths.map((path) => {
        const shown = displayViewerPath(path, cwd);
        const folder = shown.slice(0, Math.max(0, shown.lastIndexOf("/")));
        return (
          <button
            key={path}
            type="button"
            title={shown}
            className={cn(
              "flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-2 py-1 text-left text-xs text-foreground/85 transition-colors hover:bg-foreground/8 pointer-coarse:py-2 pointer-coarse:text-sm",
              path === activePath && "bg-foreground/8 text-foreground",
            )}
            onClick={() => onOpen(path)}
            onContextMenu={(event) => onContextMenu(event, path)}
          >
            <VscodeEntryIcon
              pathValue={path}
              kind="file"
              theme={theme}
              className="size-3.5 shrink-0"
            />
            <span className="shrink-0">{basenameOf(path)}</span>
            <span className="truncate text-muted-foreground">{folder}</span>
          </button>
        );
      })}
    </div>
  );
}

function FileViewerTree({
  context,
  onFileOpened,
}: {
  context: FileViewerContext;
  /** Fires on every file open, including re-opening the already-active file. */
  onFileOpened?: () => void;
}) {
  const activePath = useFileViewerStore((state) => state.activePath);
  const tabs = useFileViewerStore((state) => state.tabs);
  const treeRevealPath = useFileViewerStore((state) => state.treeRevealPath);
  const treeRevealRequestId = useFileViewerStore((state) => state.treeRevealRequestId);
  const storeOpenFile = useFileViewerStore((state) => state.openFile);
  const setActivePath = useFileViewerStore((state) => state.setActivePath);
  const outsideTabs = useMemo(() => tabs.filter(isOutsideViewerPath), [tabs]);
  const pinTab = useFileViewerStore((state) => state.pinTab);
  const { resolvedTheme } = useTheme();
  const treeViewportRef = useRef<HTMLDivElement>(null);
  const focusedTreeRevealRequestRef = useRef(-1);
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim();
  const entriesQuery = useQuery(
    projectListEntriesQueryOptions({
      environmentId: context.environmentId,
      cwd: context.cwd,
    }),
  );
  const searchQuery = useQuery(
    projectSearchEntriesQueryOptions({
      environmentId: context.environmentId,
      cwd: context.cwd,
      query: trimmedQuery,
      limit: FILE_VIEWER_SEARCH_LIMIT,
    }),
  );
  const tree = useMemo(() => buildFileTree(entriesQuery.data?.entries ?? []), [entriesQuery.data]);
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(new Set());

  const openFile = useCallback(
    (path: string) => {
      storeOpenFile(path);
      onFileOpened?.();
    },
    [onFileOpened, storeOpenFile],
  );

  // The double-click's leading single-click already opened the file as a
  // preview tab, so pinning is all that is left to do.
  const handlePinFile = useCallback((path: string) => pinTab(path), [pinTab]);

  const handleFileContextMenu = useCallback(
    (event: React.MouseEvent, path: string) => {
      event.preventDefault();
      const api = readLocalApi();
      if (!api) {
        return;
      }
      const position = { x: event.clientX, y: event.clientY };
      const target = viewerFileTarget(context.cwd, path);
      const launchers = readFileActionLaunchers(context.environmentId);
      void (async () => {
        const clicked = await api.contextMenu.show(
          fileActionMenuItems(target, launchers, [
            { id: "open-new-tab" as const, label: "Open in new tab" },
          ]),
          position,
        );
        if (clicked === "open-new-tab") {
          storeOpenFile(path, { pinned: true });
          onFileOpened?.();
        } else {
          runFileAction(clicked, target, launchers);
        }
      })();
    },
    [context.cwd, context.environmentId, onFileOpened, storeOpenFile],
  );

  const expandPathWithAncestors = useCallback((path: string) => {
    setExpandedPaths((previous) => {
      const targets = [...ancestorsOf(path), path];
      if (targets.every((target) => previous.has(target))) {
        return previous;
      }
      const next = new Set(previous);
      for (const target of targets) {
        next.add(target);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (treeRevealPath !== null) {
      if (treeRevealPath.length > 0) {
        expandPathWithAncestors(treeRevealPath);
      }
      return;
    }
    // A file outside the project has no place in the project's tree.
    if (!activePath || isOutsideViewerPath(activePath)) return;

    setExpandedPaths((previous) => {
      const ancestors = ancestorsOf(activePath);
      if (ancestors.every((ancestor) => previous.has(ancestor))) {
        return previous;
      }
      const next = new Set(previous);
      for (const ancestor of ancestors) {
        next.add(ancestor);
      }
      return next;
    });
  }, [activePath, expandPathWithAncestors, treeRevealPath, treeRevealRequestId]);

  useEffect(() => {
    if (
      treeRevealPath === null ||
      treeRevealPath.length === 0 ||
      !entriesQuery.data ||
      focusedTreeRevealRequestRef.current === treeRevealRequestId
    ) {
      return;
    }
    const animationFrame = window.requestAnimationFrame(() => {
      const container = treeViewportRef.current;
      if (!container) return;
      const target = [
        ...container.querySelectorAll<HTMLElement>("[data-file-viewer-tree-path]"),
      ].find((element) => element.dataset.fileViewerTreePath === treeRevealPath);
      if (!target) return;
      focusedTreeRevealRequestRef.current = treeRevealRequestId;
      target.focus({ preventScroll: true });
      scrollElementToContainerCenter(container, target);
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [entriesQuery.data, expandedPaths, treeRevealPath, treeRevealRequestId]);

  const handleToggleDirectory = useCallback((path: string) => {
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const handleOpenSearchResult = useCallback(
    (entry: ProjectEntry) => {
      if (entry.kind === "file") {
        openFile(entry.path);
      } else {
        expandPathWithAncestors(entry.path);
      }
      setQuery("");
    },
    [expandPathWithAncestors, openFile],
  );

  const isSearching = trimmedQuery.length > 0;
  const searchResults = searchQuery.data?.entries ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border/60 p-2">
        <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2 py-1 transition-colors focus-within:border-border">
          <SearchIcon className="size-3 shrink-0 text-muted-foreground/60" />
          <input
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && trimmedQuery.length > 0) {
                event.stopPropagation();
                setQuery("");
              }
              if (event.key === "Enter" && searchResults[0]) {
                handleOpenSearchResult(searchResults[0]);
              }
            }}
            placeholder="Go to file..."
            spellCheck={false}
            // 16px on coarse pointers: iOS Safari force-zooms focused inputs
            // below that size, which jolts the whole dialog.
            className="w-full border-0 bg-transparent text-xs text-foreground outline-none pointer-coarse:text-base"
          />
        </div>
      </div>
      <div ref={treeViewportRef} className="min-h-0 flex-1 overflow-y-auto py-1 pr-1">
        {isSearching ? (
          searchQuery.isPending ? (
            <p className="px-3 py-2 text-xs text-muted-foreground/75">Searching...</p>
          ) : searchResults.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground/75">
              No files match "{trimmedQuery}".
            </p>
          ) : (
            searchResults.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-2 py-1 text-left text-xs text-foreground/85 transition-colors hover:bg-foreground/8 pointer-coarse:py-2 pointer-coarse:text-sm"
                onClick={() => handleOpenSearchResult(entry)}
              >
                <VscodeEntryIcon
                  pathValue={entry.path}
                  kind={entry.kind}
                  theme={resolvedTheme}
                  className="size-3.5 shrink-0"
                />
                <span className="shrink-0">{basenameOf(entry.path)}</span>
                <span className="truncate text-muted-foreground/55">{entry.path}</span>
              </button>
            ))
          )
        ) : (
          <>
            {outsideTabs.length > 0 ? (
              <OutsideFilesGroup
                cwd={context.cwd}
                paths={outsideTabs}
                activePath={treeRevealPath !== null ? null : activePath}
                theme={resolvedTheme}
                onOpen={(path) => {
                  setActivePath(path);
                  onFileOpened?.();
                }}
                onContextMenu={handleFileContextMenu}
              />
            ) : null}
            {entriesQuery.isPending ? (
              <FileTreeSkeleton />
            ) : entriesQuery.isError ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                Unable to list files in this folder.
              </p>
            ) : tree.length === 0 && outsideTabs.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                No files in this folder yet.
              </p>
            ) : (
              tree.map((node) => (
                <TreeRow
                  key={node.entry.path}
                  node={node}
                  depth={0}
                  expandedPaths={expandedPaths}
                  activePath={treeRevealPath !== null ? treeRevealPath : activePath}
                  theme={resolvedTheme}
                  onToggleDirectory={handleToggleDirectory}
                  onOpenFile={openFile}
                  onPinFile={handlePinFile}
                  onFileContextMenu={handleFileContextMenu}
                />
              ))
            )}
          </>
        )}
      </div>
      {entriesQuery.data?.truncated ? (
        <p className="border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground/70">
          File list truncated; use search to find files outside the indexed set.
        </p>
      ) : null}
    </div>
  );
}

function AddSelectionToChatFooter({
  threadRef,
  activePath,
  file,
  selectedLines,
  revealLineNotice,
  canEdit,
}: {
  threadRef: ScopedThreadRef;
  activePath: string;
  file: ProjectTextFileContent;
  selectedLines: SelectedLineRange | null;
  revealLineNotice: RevealLineNotice | null;
  /** Surfaces the edit-entry gestures in the idle hint when editing is available. */
  canEdit: boolean;
}) {
  const addFileSelectionContext = useComposerDraftStore((state) => state.addFileSelectionContext);
  const close = useFileViewerStore((state) => state.close);
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const selectionCount = selectedLines ? Math.abs(selectedLines.end - selectedLines.start) + 1 : 0;
  const selectionLabel = selectedLines ? formatSelectedLineRangeLabel(selectedLines) : null;
  const revealLineNoticeLabel = revealLineNotice
    ? formatRevealLineNoticeLabel(revealLineNotice)
    : null;

  const handleAddToChat = useCallback(() => {
    const startLine = selectedLines ? Math.min(selectedLines.start, selectedLines.end) : 1;
    const endLine = selectedLines ? Math.max(selectedLines.start, selectedLines.end) : 1;
    // Attached as a composer chip (like images and terminal contexts). With a
    // selection the quoted lines are serialized at send time; without one the
    // whole file is attached as an `@path` mention the agent reads itself.
    addFileSelectionContext(threadRef, {
      id: randomUUID(),
      threadId: threadRef.threadId,
      createdAt: new Date().toISOString(),
      relativePath: activePath,
      startLine,
      endLine,
      selectedText: selectedLines ? sliceFileSelection(file.content, startLine, endLine) : "",
      ...(selectedLines ? {} : { wholeFile: true }),
    });
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "Added to chat",
        description: selectedLines
          ? `${basenameOf(activePath)} ${formatFileSelectionLineRange({ startLine, endLine })}`
          : `${basenameOf(activePath)} (whole file)`,
      }),
    );
    close();
  }, [activePath, addFileSelectionContext, close, file.content, selectedLines, threadRef]);

  return (
    // Bottom padding tracks the home-indicator inset on notched phones, where
    // the sheet runs to the screen edge.
    <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 max-sm:pb-[max(0.375rem,var(--safe-area-bottom))]">
      <span
        className={cn(
          "text-[11px]",
          revealLineNoticeLabel ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground/70",
        )}
      >
        {revealLineNoticeLabel ??
          (selectionLabel
            ? isCoarsePointer
              ? `${selectionLabel} — tap another line number to extend, tap the selection to clear.`
              : selectionLabel
            : isCoarsePointer
              ? "Tap a line number to select it, or attach the whole file as a reference."
              : canEdit
                ? "Click a line number to select (drag for a range); double-click or start typing to edit."
                : "Click a line number to select (drag for a range), or attach the whole file as a reference.")}
      </span>
      <button
        type="button"
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-foreground/10"
        onClick={handleAddToChat}
      >
        <MessageSquarePlus className="size-3.5" />
        {selectionCount > 0 ? "Add selection to chat" : "Attach file to chat"}
      </button>
    </div>
  );
}

/**
 * Load pierre's shared main-thread highlighter for a file's language and the
 * active theme before mounting the file surface. The viewer renders files
 * without the worker pool (pierre 1.3's worker render loses its request
 * under StrictMode's doubled mount), and the sync path only highlights when
 * the shared highlighter is already loaded at construction — its lazy init
 * never triggers a re-render, so a cold mount would stay blank forever.
 */
function usePierreHighlighterReady(path: string | null, themeName: string): boolean {
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const targetKey = path === null ? null : `${themeName}:${getFiletypeFromFileName(path) ?? ""}`;
  useEffect(() => {
    if (targetKey === null || path === null) {
      return;
    }
    let cancelled = false;
    const language = getFiletypeFromFileName(path);
    void preloadHighlighter({ themes: [themeName], langs: language ? [language] : [] })
      // Unknown languages reject; the file then renders unhighlighted.
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) {
          setReadyKey(targetKey);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, targetKey, themeName]);
  return readyKey === targetKey;
}

/** An image file, fitted; clicking or pinching it opens the image viewer to zoom. */
function FileViewerImage(props: {
  readonly src: string;
  readonly name: string;
  readonly path: string;
  /** A control in the corner (an SVG's "Show source"). */
  readonly action?: React.ReactNode;
}) {
  const expand = () => {
    openExpandedImagePreview({
      images: [{ src: props.src, name: props.name, path: props.path }],
      index: 0,
    });
  };
  const pinchRef = usePinchToExpand(expand);
  return (
    <div className="relative flex h-full items-center justify-center overflow-auto p-6">
      {props.action ? <div className="absolute right-3 top-3">{props.action}</div> : null}
      <img
        ref={pinchRef}
        src={props.src}
        alt={props.name}
        role="button"
        tabIndex={0}
        aria-label={`Preview ${props.name}`}
        className="max-h-full max-w-full cursor-zoom-in rounded-md border border-border/60 object-contain"
        onClick={expand}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          expand();
        }}
      />
    </div>
  );
}

function FileViewerPreview({
  context,
  wordWrap,
}: {
  context: FileViewerContext;
  wordWrap: boolean;
}) {
  const activePath = useFileViewerStore((state) => state.activePath);
  const revealLine = useFileViewerStore((state) => state.revealLine);
  const revealEndLine = useFileViewerStore((state) => state.revealEndLine);
  const revealRequestId = useFileViewerStore((state) => state.revealRequestId);
  const editMode = useFileViewerStore((state) => state.editMode);
  const setEditMode = useFileViewerStore((state) => state.setEditMode);
  const editReloadNonce = useFileViewerStore((state) => state.editReloadNonce);
  const { resolvedTheme } = useTheme();
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);
  const [revealLineNotice, setRevealLineNotice] = useState<RevealLineNotice | null>(null);
  // An SVG shows as a picture; its source is a click away, and editing works
  // on the source.
  const [svgSourcePath, setSvgSourcePath] = useState<string | null>(null);
  const isSvg = activePath !== null && SVG_FILE_PATTERN.test(activePath);
  const readAs =
    isSvg && (editMode || svgSourcePath === activePath) ? ("text" as const) : undefined;

  const fileQuery = useQuery(
    projectReadFileQueryOptions({
      environmentId: context.environmentId,
      cwd: context.cwd,
      relativePath: activePath,
      as: readAs,
    }),
  );
  const file = fileQuery.data;
  const themeName = useCodeThemeName();
  const highlighterReady = usePierreHighlighterReady(activePath, themeName);

  useEffect(() => {
    setSelectedLines(null);
    setRevealLineNotice(null);
  }, [activePath]);

  // Chat line references always land in view mode: the reveal range is shown
  // via line selection, which pierre disables while an editor is attached.
  useEffect(() => {
    if (revealLine !== null) {
      setEditMode(false);
    }
  }, [revealLine, revealRequestId, setEditMode]);

  // Reveal a requested line once content is available: select it only when it
  // exists, ratio-scroll immediately for fast feedback, then snap to the exact
  // row once pierre's (async, worker-highlighted) DOM carries it.
  useEffect(() => {
    if (!revealLine || !file || file.kind !== "text") {
      setRevealLineNotice(null);
      return;
    }
    const totalLines = countRenderableTextLines(file.content);
    const revealTarget = resolveRevealLineTarget({
      line: revealLine,
      endLine: revealEndLine,
      totalLines,
    });
    setSelectedLines(revealTarget.selectedRange);
    setRevealLineNotice(revealTarget.notice);

    const container = scrollContainerRef.current;
    if (container) {
      const ratio = (revealTarget.scrollRange.start - 1) / totalLines;
      container.scrollTop = Math.max(
        0,
        container.scrollHeight * ratio - container.clientHeight / 2,
      );
    }

    // Pierre stamps rows inside a shadow root with a 0-based `data-line-index`.
    const findLineElement = () =>
      scrollContainerRef.current
        ? findRenderedPierreLineElement(
            scrollContainerRef.current,
            revealTarget.scrollRange.start - 1,
          )
        : null;
    const deadline = performance.now() + 2_500;
    let cancelled = false;
    const attemptPreciseScroll = () => {
      if (cancelled) {
        return;
      }
      const lineElement = findLineElement();
      if (lineElement) {
        const container = scrollContainerRef.current;
        if (container) {
          scrollElementToContainerCenter(container, lineElement);
        }
        return;
      }
      if (performance.now() < deadline) {
        timer = window.setTimeout(attemptPreciseScroll, 120);
      }
    };
    let timer = window.setTimeout(attemptPreciseScroll, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [file, revealEndLine, revealLine, revealRequestId]);

  const canEnterEdit =
    !isCoarsePointer &&
    activePath !== null &&
    file?.kind === "text" &&
    !file.truncated &&
    file.editBlock === undefined;

  // Scroll a line into view before the editor pane replaces the preview (the
  // shared scroll container keeps its position across the swap): center the
  // rendered row when it exists off-screen, else ratio-scroll toward it.
  const ensureLineVisible = useCallback(
    (lineIndex: number) => {
      const container = scrollContainerRef.current;
      if (!container || !file || file.kind !== "text") {
        return;
      }
      const lineElement = findRenderedPierreLineElement(container, lineIndex);
      if (lineElement) {
        const containerRect = container.getBoundingClientRect();
        const lineRect = lineElement.getBoundingClientRect();
        if (lineRect.top >= containerRect.top && lineRect.bottom <= containerRect.bottom) {
          return;
        }
        scrollElementToContainerCenter(container, lineElement);
        return;
      }
      const totalLines = countRenderableTextLines(file.content);
      const ratio = lineIndex / totalLines;
      container.scrollTop = Math.max(
        0,
        container.scrollHeight * ratio - container.clientHeight / 2,
      );
    },
    [file],
  );

  // Type-to-edit: a plain printable keystroke in view mode carries editing
  // intent, so enter edit mode and replay it there instead of swallowing it.
  // The caret lands on the selected line when one is picked, else at the top.
  // The listener stays mounted in edit mode to catch burst typing that lands
  // before the editor attaches (a remount plus a rAF away): those keystrokes
  // extend the pending seed instead of dropping. Once the editor is attached
  // and focused, keystrokes target its editable surface and skip both paths.
  useEffect(() => {
    if (!canEnterEdit || !activePath || !file || file.kind !== "text") {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isPrintableKeydown(event)) {
        return;
      }
      if (isEditableEventTarget(event.composedPath()[0] ?? event.target)) {
        return;
      }
      const store = useFileViewerStore.getState();
      if (store.editMode) {
        // Mid-burst keystrokes are ordinary typing, space included.
        if (store.appendToEditSeed(activePath, event.key)) {
          event.preventDefault();
        }
        return;
      }
      if (!isTypeToEditKeydown(event)) {
        return;
      }
      event.preventDefault();
      const caretLine = selectedLines ? Math.min(selectedLines.start, selectedLines.end) - 1 : 0;
      ensureLineVisible(caretLine);
      setEditMode(true, { path: activePath, line: caretLine, character: 0, insertText: event.key });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activePath, canEnterEdit, ensureLineVisible, file, selectedLines, setEditMode]);

  // Double-click on code enters edit mode with the caret at the end of the
  // clicked line. Line numbers and the gutter stay reserved for selection.
  const handlePreviewDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!canEnterEdit || editMode || !activePath || !file || file.kind !== "text") {
        return;
      }
      const target = resolveDoubleClickEditTarget(event.nativeEvent.composedPath());
      if (target.kind === "line-number-gutter") {
        return;
      }
      if (target.lineIndex === null) {
        setEditMode(true);
        return;
      }
      setEditMode(true, {
        path: activePath,
        line: target.lineIndex,
        character: lineEndCharacter(file.content, target.lineIndex),
      });
    },
    [activePath, canEnterEdit, editMode, file, setEditMode],
  );

  const pierreOptions = useMemo(
    () => ({
      disableFileHeader: true,
      overflow: wordWrap ? ("wrap" as const) : ("scroll" as const),
      theme: themeName,
      themeType: resolvedTheme,
      // Same background overrides as the diff panel so files render on the
      // app's card tone instead of the pierre theme's pure black/white, plus
      // row-hover styling so selectable lines read as interactive.
      unsafeCSS: FILE_VIEWER_UNSAFE_CSS,
      enableLineSelection: true,
      // Hover stamping (`data-hovered`) is opt-in; line numbers are the
      // selection affordance (GitHub-style), no gutter utility.
      lineHoverHighlight: "both" as const,
      onLineSelected: (range: SelectedLineRange | null) => {
        setRevealLineNotice(null);
        setSelectedLines((previous) =>
          isCoarsePointer ? resolveCoarseLineSelection(previous, range) : range,
        );
      },
      // `selectedLines` puts pierre in controlled-selection mode, where drags
      // paint nothing until the host echoes the range back. Mirror each drag
      // delta into state so the highlight tracks the pointer. Fine pointers
      // only: coarse taps resolve against the previous selection above, which
      // live raw updates would clobber.
      ...(isCoarsePointer
        ? {}
        : {
            onLineSelectionChange: (range: SelectedLineRange | null) => {
              setRevealLineNotice(null);
              setSelectedLines(range);
            },
          }),
    }),
    [isCoarsePointer, resolvedTheme, themeName, wordWrap],
  );

  if (!activePath) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground/70">
        Select a file to preview it.
      </div>
    );
  }

  if (fileQuery.isPending) {
    return (
      <div className="h-full overflow-auto [background:color-mix(in_srgb,var(--card)_90%,var(--background))]">
        <FileCodeSkeleton label={`Loading ${basenameOf(activePath)}`} />
      </div>
    );
  }

  if (fileQuery.isError || !file) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground/75">
        <FileWarning className="size-5" />
        Unable to read {basenameOf(activePath)}.
      </div>
    );
  }

  const outside = isOutsideViewerPath(activePath);

  if (file.kind === "missing") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center text-sm text-muted-foreground/75">
        <FileX className="mb-0.5 size-5" />
        <p>
          {outside
            ? `${basenameOf(activePath)} doesn't exist.`
            : `${basenameOf(activePath)} doesn't exist in this project.`}
        </p>
        <p className="text-xs text-muted-foreground/55">
          It may have been deleted or renamed since it was referenced.
        </p>
      </div>
    );
  }

  if (file.kind === "image") {
    return (
      <FileViewerImage
        src={`data:${file.mimeType};base64,${file.base64}`}
        name={basenameOf(activePath)}
        path={activePath}
        action={
          isSvg ? (
            <Button size="xs" variant="outline" onClick={() => setSvgSourcePath(activePath)}>
              <CodeIcon aria-hidden className="size-3" />
              Show source
            </Button>
          ) : null
        }
      />
    );
  }

  if (file.kind === "document") {
    return <FileViewerPdf base64={file.base64} name={basenameOf(activePath)} />;
  }

  if (file.kind === "binary") {
    const mediaKind = classifyMediaPath(activePath);
    if (mediaKind === "video" || mediaKind === "audio") {
      return (
        <FileViewerMedia
          key={activePath}
          environmentId={context.environmentId}
          cwd={context.cwd}
          path={activePath}
          size={file.size}
          mediaKind={mediaKind}
          fallbackActions={<FileViewerFallbackActions context={context} path={activePath} />}
        />
      );
    }
    return <FileViewerCantShow context={context} path={activePath} size={file.size} />;
  }

  const isEditing = editMode && !file.truncated && file.editBlock === undefined && !isCoarsePointer;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {readAs === "text" ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-1">
          <span className="text-[11px] text-muted-foreground">SVG source</span>
          {/* While editing, the source is all there is: going back to the
              picture finishes editing too, saving like Done. */}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setSvgSourcePath(null);
              if (editMode) setEditMode(false);
            }}
          >
            <ImageIcon aria-hidden className="size-3" />
            Show picture
          </Button>
        </div>
      ) : null}
      {file.truncated ? (
        <p className="border-b border-border/60 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
          Large file: showing the first {Math.ceil(file.content.length / 1024)} KB of{" "}
          {Math.ceil(file.size / 1024)} KB, read-only{editMode ? " (too large to edit)" : ""}.
        </p>
      ) : null}
      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-auto [background:color-mix(in_srgb,var(--card)_90%,var(--background))]"
        onDoubleClick={isEditing ? undefined : handlePreviewDoubleClick}
      >
        {/* Keyed per file: the wrapper only force-renders on options changes,
            so in-place file switches would paint stale/blank content. The
            view key hashes contents so returning from an edit repaints even
            when the size is unchanged. */}
        {isEditing ? (
          <FileEditorPane
            // The reload nonce remounts the pane when a conflict resolves by
            // adopting the disk state, re-seeding the editor from the cache.
            key={`edit:${context.cwd}:${activePath}:${readAs ?? ""}:${editReloadNonce}`}
            context={context}
            path={activePath}
            as={readAs}
            initialContents={file.content}
            initialContentHash={file.contentHash}
            wordWrap={wordWrap}
          />
        ) : !highlighterReady ? (
          <FileCodeSkeleton label={`Loading ${basenameOf(activePath)}`} />
        ) : (
          <PierreFile
            key={`${context.cwd}:${activePath}`}
            file={{
              name: activePath,
              contents: file.content,
              cacheKey: `${context.cwd}:${activePath}:${fnv1a32(file.content)}`,
            }}
            selectedLines={selectedLines}
            // Main-thread highlighting: pierre 1.3's worker-pool render never
            // completes for a plain File under StrictMode's doubled mount
            // (the re-mounted instance waits forever on the first mount's
            // deduped request). Diffs are unaffected; files are capped at
            // 1MB, so sync highlighting stays acceptable.
            disableWorkerPool
            options={pierreOptions}
          />
        )}
      </div>
      {isEditing ? (
        <FileEditorStatusFooter
          context={context}
          activePath={activePath}
          as={readAs}
          outside={outside}
          original={file.original}
        />
      ) : context.threadRef ? (
        <AddSelectionToChatFooter
          threadRef={context.threadRef}
          activePath={activePath}
          file={file}
          selectedLines={selectedLines}
          revealLineNotice={revealLineNotice}
          canEdit={canEnterEdit}
        />
      ) : null}
    </div>
  );
}

/**
 * Edit-mode footer: save lifecycle for the active file. Autosave means the
 * status usually reads "All changes saved" within a second of typing. A
 * conflict (the file changed on disk under this buffer) swaps the footer for
 * an inline resolution prompt.
 */
function FileEditorStatusFooter({
  context,
  activePath,
  as,
  outside,
  original,
}: {
  context: FileViewerContext;
  activePath: string;
  as: "text" | undefined;
  /** Outside the project: no git history, so the kept original is the way back. */
  outside: boolean;
  original: ProjectFileOriginal | undefined;
}) {
  const queryClient = useQueryClient();
  const saveState = useFileViewerStore((state) => state.editSaveState[activePath]);
  const saveShortcutLabel = isMacPlatform(navigator.platform) ? "⌘S" : "Ctrl+S";

  if (saveState === "conflict") {
    const target = {
      environmentId: context.environmentId,
      cwd: context.cwd,
      path: activePath,
      as,
    };
    return (
      <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-amber-500/10 px-3 py-1.5 max-sm:pb-[max(0.375rem,var(--safe-area-bottom))]">
        <span className="text-[11px] text-amber-600 dark:text-amber-400">
          This file changed on disk while you were editing.
        </span>
        <span className="flex items-center gap-1.5">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center rounded-md border border-border/70 bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-foreground/10"
            onClick={() => {
              void resolveFileConflict(target, "reload");
            }}
          >
            Reload file
          </button>
          <button
            type="button"
            className="inline-flex cursor-pointer items-center rounded-md border border-border/70 bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-foreground/10"
            onClick={() => {
              void resolveFileConflict(target, "overwrite");
            }}
          >
            Keep my version
          </button>
        </span>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 max-sm:pb-[max(0.375rem,var(--safe-area-bottom))]">
      <span
        className={cn(
          "text-[11px]",
          saveState === "error" ? "text-red-600 dark:text-red-400" : "text-muted-foreground/70",
        )}
      >
        {saveState === "error"
          ? `Save failed — press ${saveShortcutLabel} to retry.`
          : saveState
            ? "Saving..."
            : "All changes saved"}
        {outside ? " · outside this project, not tracked by git" : null}
      </span>
      {original ? (
        <button
          type="button"
          title={`Puts back the file as it was on ${new Date(original.savedAt).toLocaleString()}, before the first save here`}
          className="inline-flex cursor-pointer items-center rounded-md border border-border/70 bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-foreground/10"
          onClick={() => {
            void restoreFileOriginal({
              environmentId: context.environmentId,
              cwd: context.cwd,
              path: activePath,
              as,
              queryClient,
            });
          }}
        >
          Restore original
        </button>
      ) : (
        <span className="text-[11px] text-muted-foreground/50">
          Changes save automatically · {saveShortcutLabel} saves now
        </span>
      )}
    </div>
  );
}

/**
 * A file the viewer can't show (a Word document, a database, an archive):
 * where it is, and the ways to get at it. Nothing here opens it in another
 * app directly, since a file that looks like a document can be a program.
 */
function FileViewerCantShow({
  context,
  path,
  size,
}: {
  context: FileViewerContext;
  path: string;
  size: number;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
      <FileImage aria-hidden className="size-5" />
      <p>
        {basenameOf(path)} can't be shown here ({Math.ceil(size / 1024)} KB).
      </p>
      <div className="flex items-center gap-2">
        <FileViewerFallbackActions context={context} path={path} />
      </div>
    </div>
  );
}

/** Reveal and Copy path: what is left to do with a file the viewer can't show. */
function FileViewerFallbackActions({
  context,
  path,
}: {
  context: FileViewerContext;
  path: string;
}) {
  const target = viewerFileTarget(context.cwd, path);
  const launchers = readFileActionLaunchers(context.environmentId);
  return (
    <>
      {launchers.canReveal ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => runFileAction("reveal", target, launchers)}
        >
          {`Reveal in ${editorLabel("file-manager")}`}
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        onClick={() => runFileAction("copy-path", target, launchers)}
      >
        Copy path
      </Button>
    </>
  );
}

function FileViewerTabs({
  context,
  onTabSelected,
}: {
  context: FileViewerContext;
  /** Fires on every tab click, including re-selecting the active tab. */
  onTabSelected?: () => void;
}) {
  const tabs = useFileViewerStore((state) => state.tabs);
  const activePath = useFileViewerStore((state) => state.activePath);
  const previewPath = useFileViewerStore((state) => state.previewPath);
  const editSaveState = useFileViewerStore((state) => state.editSaveState);
  const setActivePath = useFileViewerStore((state) => state.setActivePath);
  const pinTab = useFileViewerStore((state) => state.pinTab);
  const closeTab = useFileViewerStore((state) => state.closeTab);
  const closeOtherTabs = useFileViewerStore((state) => state.closeOtherTabs);
  const closeAllTabs = useFileViewerStore((state) => state.closeAllTabs);
  const handleTabContextMenu = useCallback(
    (event: React.MouseEvent, tab: string) => {
      event.preventDefault();
      const api = readLocalApi();
      if (!api) {
        return;
      }
      const position = { x: event.clientX, y: event.clientY };
      const target = viewerFileTarget(context.cwd, tab);
      const launchers = readFileActionLaunchers(context.environmentId);
      void (async () => {
        const clicked = await api.contextMenu.show(
          [
            ...(tab === previewPath ? [{ id: "keep-open" as const, label: "Keep open" }] : []),
            { id: "close" as const, label: "Close" },
            { id: "close-others" as const, label: "Close others", disabled: tabs.length <= 1 },
            { id: "close-all" as const, label: "Close all" },
            ...fileActionMenuItems(target, launchers),
          ],
          position,
        );
        if (clicked === "keep-open") {
          pinTab(tab);
        } else if (clicked === "close") {
          closeTab(tab);
        } else if (clicked === "close-others") {
          closeOtherTabs(tab);
        } else if (clicked === "close-all") {
          closeAllTabs();
        } else {
          runFileAction(clicked, target, launchers);
        }
      })();
    },
    [
      closeAllTabs,
      closeOtherTabs,
      closeTab,
      context.cwd,
      context.environmentId,
      pinTab,
      previewPath,
      tabs.length,
    ],
  );

  return (
    // ScrollArea gives overflow discoverability without geometry changes:
    // edge mask-fades appear only on sides with hidden tabs, and the overlay
    // scrollbar fades in on hover/scroll without occupying layout height.
    <ScrollArea
      scrollFade
      observeContentResize
      contentClassName="h-full"
      horizontalWheelScroll
      className="min-w-0 flex-1 self-stretch [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:mx-1 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:my-0.5 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:h-1 [&_[data-slot=scroll-area-scrollbar][data-orientation=horizontal]]:opacity-100"
    >
      <div className="flex h-full items-center gap-1">
        {tabs.map((tab) => {
          const tabSaveState = editSaveState[tab];
          return (
            <div
              key={tab}
              className={cn(
                "group flex shrink-0 items-center gap-0.5 rounded-md border border-transparent py-0.5 pl-2 pr-0.5 text-xs text-muted-foreground/80 transition-colors hover:bg-foreground/8",
                tab === activePath && "border-border/70 bg-foreground/8 text-foreground",
              )}
              onContextMenu={(event) => handleTabContextMenu(event, tab)}
            >
              <button
                type="button"
                className={cn(
                  "cursor-pointer border-0 bg-transparent p-0 py-0.5 text-inherit pointer-coarse:py-1.5",
                  // Preview tab: italic title, VS Code style. Double-click
                  // (here or in the tree) keeps it open for good.
                  tab === previewPath && "italic",
                )}
                onClick={() => {
                  setActivePath(tab);
                  onTabSelected?.();
                }}
                onDoubleClick={() => pinTab(tab)}
              >
                {basenameOf(tab)}
              </button>
              <button
                type="button"
                aria-label={`Close ${tab}`}
                className={cn(
                  "inline-flex cursor-pointer items-center rounded-sm border-0 bg-transparent p-1 text-muted-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground pointer-coarse:p-2",
                  tab !== activePath && "text-muted-foreground/30",
                )}
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(tab);
                }}
              >
                {/* Unsaved dot swaps to the close X on tab hover, VS Code style. */}
                {tabSaveState ? (
                  <>
                    <span
                      className="inline-flex size-3 items-center justify-center group-hover:hidden"
                      aria-hidden
                    >
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          tabSaveState === "error"
                            ? "bg-red-500"
                            : tabSaveState === "conflict"
                              ? "bg-amber-500"
                              : "bg-foreground/70",
                        )}
                      />
                    </span>
                    <X className="hidden size-3 group-hover:inline-flex" />
                  </>
                ) : (
                  <X className="size-3" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    </ScrollArea>
  );
}

/**
 * Open-the-active-file counterpart of the chat header's project crumb menu:
 * the primary button shows which editor will launch (icon + named tooltip),
 * the chevron menu switches the shared preferred-editor choice. Selecting the
 * file manager makes the primary action reveal the file.
 */
function FileViewerOpenInControl({
  context,
  activePath,
}: {
  context: FileViewerContext;
  activePath: string;
}) {
  const availableEditors = useServerAvailableEditors();
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(availableEditors);
  const options = useEditorOpenOptions(availableEditors);
  const primaryOption = options.find(({ value }) => value === preferredEditor) ?? null;
  const primaryLabel = primaryOption ? editorOpenActionLabel(primaryOption) : "Open in editor";

  return (
    <Group aria-label="Open file in editor" className="shrink-0">
      <Button
        size="icon-xs"
        variant="ghost"
        disabled={!preferredEditor}
        onClick={() => {
          if (preferredEditor) {
            openPathInEditor(context.cwd, activePath, preferredEditor);
          }
        }}
        aria-label={primaryLabel}
        tooltip={primaryLabel}
      >
        {primaryOption ? (
          <primaryOption.Icon aria-hidden="true" className="size-3.5" />
        ) : (
          <FolderClosedIcon aria-hidden="true" className="size-3.5" />
        )}
      </Button>
      <Menu>
        <MenuTrigger
          render={<Button aria-label="Open file options" size="icon-xs" variant="ghost" />}
        >
          <ChevronDownIcon aria-hidden="true" className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <EditorOpenRadioGroup
            options={options}
            preferredEditor={preferredEditor}
            onSelect={setPreferredEditor}
          />
        </MenuPopup>
      </Menu>
    </Group>
  );
}

function FileViewerLayout({ context }: { context: FileViewerContext }) {
  const activePath = useFileViewerStore((state) => state.activePath);
  const treeRevealPath = useFileViewerStore((state) => state.treeRevealPath);
  const close = useFileViewerStore((state) => state.close);
  const editMode = useFileViewerStore((state) => state.editMode);
  const setEditMode = useFileViewerStore((state) => state.setEditMode);
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  // Persisted preference: the toggle writes straight to settings (optimistic
  // local apply + fire-and-forget RPC), so it sticks until toggled again.
  // Coarse pointers instead default to wrap and toggle a session-scoped
  // override, so a phone never rewrites the shared desktop preference.
  const wordWrapSetting = useSettings((settings) => settings.fileViewerWordWrap);
  const coarsePointerWordWrap = useFileViewerStore((state) => state.coarsePointerWordWrap);
  const setCoarsePointerWordWrap = useFileViewerStore((state) => state.setCoarsePointerWordWrap);
  const { updateSettings } = useUpdateSettings();
  const wordWrap = isCoarsePointer ? (coarsePointerWordWrap ?? true) : wordWrapSetting;
  // Shares the preview's read, so this costs no extra request.
  const activeFileQuery = useQuery(
    projectReadFileQueryOptions({
      environmentId: context.environmentId,
      cwd: context.cwd,
      relativePath: activePath,
    }),
  );
  const editBlocked =
    activeFileQuery.data?.kind === "text" ? editBlockReason(activeFileQuery.data.editBlock) : null;
  const editLocked = editBlocked !== null && !editMode;

  // Below the `sm` breakpoint the tree and preview share the screen one at a
  // time (a 256px tree beside code is unusable on a phone); every file-open
  // interaction lands on the preview, and the header's tree button goes back.
  // Desktop ignores this state entirely — both panes stay visible.
  const [mobilePane, setMobilePane] = useState<"tree" | "preview">(
    treeRevealPath !== null || !activePath ? "tree" : "preview",
  );
  const showPreviewPane = useCallback(() => setMobilePane("preview"), []);
  useEffect(() => {
    setMobilePane(treeRevealPath !== null || !activePath ? "tree" : "preview");
  }, [activePath, treeRevealPath]);

  return (
    <>
      {/* Fixed-height header so it doesn't collapse when no tabs are
          open, with an inline close button that centers with the row. */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        {mobilePane === "preview" ? (
          <button
            type="button"
            aria-label="Show project files"
            className="inline-flex shrink-0 cursor-pointer items-center rounded-md border-0 bg-transparent p-1.5 text-muted-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground pointer-coarse:p-2.5 sm:hidden"
            onClick={() => setMobilePane("tree")}
          >
            <FolderTree className="size-4" />
          </button>
        ) : null}
        <FileViewerTabs context={context} onTabSelected={showPreviewPane} />
        {activePath ? <FileViewerOpenInControl context={context} activePath={activePath} /> : null}
        {activePath && !isCoarsePointer ? (
          // `aria-disabled` rather than `disabled` while editing is blocked:
          // a disabled toggle drops pointer events, so the tooltip saying why
          // would never open.
          <Toggle
            aria-label={editMode ? "Done editing" : "Edit file"}
            tooltip={editBlocked ?? (editMode ? "Done editing" : "Edit file")}
            size="xs"
            className={cn(
              "shrink-0 gap-1 px-1.5",
              editLocked && "cursor-default opacity-64 hover:bg-transparent",
            )}
            aria-disabled={editLocked || undefined}
            pressed={editMode}
            onPressedChange={(pressed) => {
              if (editLocked) return;
              setEditMode(Boolean(pressed));
            }}
          >
            <PencilLine className="size-3" />
            <span className="text-xs">{editMode ? "Done" : "Edit"}</span>
          </Toggle>
        ) : null}
        {activePath ? (
          <Toggle
            aria-label={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            tooltip={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            size="xs"
            className="shrink-0"
            pressed={wordWrap}
            onPressedChange={(pressed) => {
              if (isCoarsePointer) {
                setCoarsePointerWordWrap(Boolean(pressed));
              } else {
                updateSettings({ fileViewerWordWrap: Boolean(pressed) });
              }
            }}
          >
            <TextWrapIcon className="size-3" />
          </Toggle>
        ) : null}
        {activePath ? (
          <span className="max-w-[36ch] shrink-0 truncate text-[11px] text-muted-foreground/60 max-sm:hidden">
            {displayViewerPath(activePath, context.cwd)}
          </span>
        ) : null}
        <button
          type="button"
          aria-label="Close file viewer"
          className="inline-flex shrink-0 cursor-pointer items-center rounded-md border-0 bg-transparent p-1.5 text-muted-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground pointer-coarse:p-2.5"
          onClick={close}
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "w-64 shrink-0 border-r border-border/60 max-sm:w-full max-sm:border-r-0",
            mobilePane === "preview" && "max-sm:hidden",
          )}
        >
          <FileViewerTree context={context} onFileOpened={showPreviewPane} />
        </div>
        <div className={cn("min-w-0 flex-1", mobilePane === "tree" && "max-sm:hidden")}>
          <FileViewerPreview context={context} wordWrap={wordWrap} />
        </div>
      </div>
    </>
  );
}

export default function FileViewerOverlay() {
  const isOpen = useFileViewerStore((state) => state.isOpen);
  const context = useFileViewerStore((state) => state.context);
  const close = useFileViewerStore((state) => state.close);

  if (!context) {
    return null;
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          close();
        }
      }}
    >
      {/* Desktop sizes are `sm:`-scoped so the popup's bottom-sheet mobile
          styling wins below that: a full-width sheet filling the viewport
          under the 3rem (pt-12) backdrop reveal. The desktop width is the
          dialog viewport's own room less a rem each side (2rem off each edge
          of the window), which keeps it off a screen's side strips too. */}
      <DialogPopup
        showCloseButton={false}
        className="flex h-[calc(100dvh-3rem)] flex-col gap-0 overflow-hidden p-0 sm:h-[86vh] sm:w-[calc(100%-2rem)] sm:max-w-[1400px]"
      >
        <DialogTitle className="sr-only">Project files</DialogTitle>
        <DiffWorkerPoolProvider>
          <FileViewerLayout context={context} />
        </DiffWorkerPoolProvider>
      </DialogPopup>
    </Dialog>
  );
}

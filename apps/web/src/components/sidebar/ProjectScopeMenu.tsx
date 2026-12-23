import {
  BellOffIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  SearchIcon,
} from "lucide-react";
import React, { memo, useCallback, useMemo, useState } from "react";
import type {
  ContextMenuItem,
  EnvironmentId,
  InboxSort,
  SidebarGrouping,
  SidebarProjectGroupingMode,
} from "@threadlines/contracts";
import { scopeProjectRef } from "@threadlines/client-runtime";

import { cn, newCommandId } from "../../lib/utils";
import { SIDEBAR_LIST_FIELD_CLASS } from "./sidebarListField";
import { readLocalApi } from "../../localApi";
import { readEnvironmentApi } from "../../environmentApi";
import { readEnvironmentDescriptor } from "../../environments/runtime";
import { readPrimaryEnvironmentDescriptor } from "../../environments/primary";
import { PROJECT_BRIEF_MENU_LABEL, projectBriefLocation } from "../../projectBrief";
import { readProjectSetupSourceAmong } from "../../environments/projectSetups/projectSetupTargets";
import { useComposerDraftStore } from "../../composerDraftStore";
import { selectSidebarThreadsForProjectRefs, useStore } from "../../store";
import {
  createLeadChat,
  environmentSupportsProjectLead,
  leadSettingRefusal,
  projectLeadRef,
} from "../../leadChat";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useNavigate } from "@tanstack/react-router";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { keepActivationKeys, PROJECT_SEARCH_MIN_PROJECTS } from "../projectMenu.logic";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import {
  deriveProjectGroupingOverrideKey,
  selectProjectGroupingSettings,
} from "../../logicalProject";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import type { ProjectScopeOption } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { ChromeTooltip } from "./ChromeIconButton";
import { openProjectSetupDialog } from "../ProjectSetupDialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MENU_PICK_ITEM_CLASS_NAME,
  MENU_PICK_ITEM_SELECTED_CLASS_NAME,
  MenuCheckboxItem,
  MenuEmpty,
  MenuFilterInput,
  MenuFilterProvider,
  MenuItem,
  MenuList,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";
import { addComputerNotConnectedNotice } from "../computerConnectionNotices";
import { copyWithNotice } from "../ui/copyWithNotice";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { InboxViewMenu, type EnvironmentScopeOption } from "./InboxViewMenu";

const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  repository: "Group by repository",
  repository_path: "Group by repository path",
  separate: "Keep separate",
};

function projectGroupingModeDescription(mode: SidebarProjectGroupingMode): string {
  switch (mode) {
    case "repository":
      return "Projects from the same repository share one sidebar row.";
    case "repository_path":
      return "Projects group only when both the repository and repo-relative path match.";
    case "separate":
      return "Every project path gets its own sidebar row.";
  }
}

function formatProjectMemberActionLabel(
  member: SidebarProjectGroupMember,
  groupedProjectCount: number,
): string {
  if (groupedProjectCount <= 1) {
    return member.name;
  }

  return member.environmentLabel ? `${member.environmentLabel} — ${member.cwd}` : member.cwd;
}

const SET_UP_ELSEWHERE_ITEM_ID = "set-up-elsewhere";
const PROJECT_BRIEF_ITEM_ID = "project-brief";
const MUTE_ALERTS_ITEM_ID = "mute-phone-alerts";
const UNMUTE_ALERTS_ITEM_ID = "unmute-phone-alerts";

/**
 * Mutes or unmutes phone alerts for a project's copies that aren't that way yet,
 * each on its own computer: that computer is what sends them. One it can't
 * reach, or one too old to keep a mute, says so and the others still change.
 */
async function setProjectPhoneAlertsMuted(
  members: ReadonlyArray<SidebarProjectGroupMember>,
  muted: boolean,
): Promise<void> {
  const failure = muted ? "Couldn't mute phone alerts" : "Couldn't unmute phone alerts";
  await Promise.all(
    members
      .filter((member) => (member.phoneAlertsMuted === true) !== muted)
      .map(async (member) => {
        const api = readEnvironmentApi(member.environmentId);
        if (!api) {
          addComputerNotConnectedNotice({ environmentId: member.environmentId, failure });
          return;
        }
        const descriptor = readEnvironmentDescriptor(member.environmentId);
        if (descriptor && descriptor.capabilities.phoneAlertControls !== true) {
          toastManager.add({
            type: "warning",
            title: failure,
            description: `Update Threadlines on ${descriptor.label} to use this there.`,
          });
          return;
        }
        try {
          await api.orchestration.dispatchCommand({
            type: "project.meta.update",
            commandId: newCommandId(),
            projectId: member.id,
            phoneAlertsMuted: muted,
          });
        } catch (error) {
          toastManager.add(failureNotice({ title: failure, error }));
        }
      }),
  );
}

const SCOPE_ITEM_CLASS_NAME = MENU_PICK_ITEM_CLASS_NAME;
const SCOPE_ITEM_SELECTED = MENU_PICK_ITEM_SELECTED_CLASS_NAME;

/** How many picked projects the trigger draws an icon for. */
const TRIGGER_FAVICON_LIMIT = 3;

/**
 * What the trigger calls the picked projects: their names while two fit, a
 * count past that -- at sidebar widths a third name is only ever an ellipsis.
 */
function describeScopedProjects(projects: readonly SidebarProjectSnapshot[]): string {
  return projects.length <= 2
    ? projects.map((project) => project.displayName).join(", ")
    : `${projects.length} projects`;
}

export interface ProjectScopeMenuProps {
  options: readonly ProjectScopeOption[];
  projectByKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  /** The projects the list is narrowed to, in the order they were picked; empty is All. */
  scopedProjectKeys: readonly string[];
  /** Replaces the whole scope: empty for All projects, one key for "Only". */
  onScopeChange: (projectKeys: readonly string[]) => void;
  /** Adds a project to the scope, or takes it out. */
  onToggleScopeProject: (projectKey: string) => void;
  /** The View button's settings; see {@link InboxViewMenu}. */
  environmentOptions: readonly EnvironmentScopeOption[];
  disconnectedComputers: readonly EnvironmentScopeOption[];
  onConnectComputer: (environmentId: EnvironmentId) => void;
  scopedEnvironmentId: string | null;
  onEnvironmentScopeChange: (environmentId: string | null) => void;
  roomsOnly: boolean | null;
  onRoomsOnlyChange: (roomsOnly: boolean) => void;
  grouping: SidebarGrouping | null;
  onGroupingChange: (grouping: SidebarGrouping) => void;
  sort: InboxSort;
  onSortChange: (sort: InboxSort) => void;
  onResetCustomOrder: () => void;
  /** `opener` is where focus returns when Add project closes. */
  onAddProject: (opener?: HTMLElement) => void;
  /**
   * Puts search among these controls, where the list has no search field of its
   * own above them.
   */
  onSearch?: (() => void) | undefined;
  searchShortcutLabel?: string | null | undefined;
}

/**
 * The scope filter: one quiet line naming what the list is showing.
 *
 * Projects stopped being a tree, so this is where a project is addressed.
 * Clicking one adds it to the list's scope or takes it out, and the menu stays
 * open for the next; "Only" on a row narrows straight to that one project.
 * Right-clicking a project opens what the project header used to hold
 * (rename, grouping, path, removal), which keeps those off the menu itself. A
 * menu scales with the pane where a chip row could not, and a long one gets a
 * search line on a mouse (on a phone, focusing it would raise the keyboard
 * every time the menu opened).
 *
 * The menu holds projects only. Which computer, which kind of thread and how
 * rows group are set once and left, so they sit behind the View button beside
 * it rather than lengthening a menu used all day.
 */
export const ProjectScopeMenu = memo(function ProjectScopeMenu(props: ProjectScopeMenuProps) {
  const navigate = useNavigate();
  const {
    options,
    projectByKey,
    scopedProjectKeys,
    onScopeChange,
    onToggleScopeProject,
    environmentOptions,
    disconnectedComputers,
    onConnectComputer,
    scopedEnvironmentId,
    onEnvironmentScopeChange,
    roomsOnly,
    onRoomsOnlyChange,
    grouping,
    onGroupingChange,
    sort,
    onSortChange,
    onResetCustomOrder,
    onAddProject,
    onSearch,
    searchShortcutLabel = null,
  } = props;
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const { updateSettings } = useUpdateSettings();
  // Controlled so "Only" can close it: toggling a project leaves it open.
  const [menuOpen, setMenuOpen] = useState(false);
  // The row of controls the menu drops from. The menu takes the row's width
  // rather than its widest name, so a long project name truncates instead of
  // stretching the menu past the sidebar.
  const [controlsRow, setControlsRow] = useState<HTMLDivElement | null>(null);
  // Controlled so the rows that are not projects can step aside while a
  // search is typed; the menu clears it as it closes.
  const [projectQuery, setProjectQuery] = useState("");
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const showProjectSearch = !isCoarsePointer && options.length >= PROJECT_SEARCH_MIN_PROJECTS;
  const searching = showProjectSearch && projectQuery.trim().length > 0;
  const [projectRenameTarget, setProjectRenameTarget] = useState<SidebarProjectGroupMember | null>(
    null,
  );
  const [projectRenameTitle, setProjectRenameTitle] = useState("");
  const [projectGroupingTarget, setProjectGroupingTarget] =
    useState<SidebarProjectGroupMember | null>(null);
  const [projectGroupingSelection, setProjectGroupingSelection] = useState<
    SidebarProjectGroupingMode | "inherit"
  >("inherit");

  const openProjectRenameDialog = useCallback((member: SidebarProjectGroupMember) => {
    setProjectRenameTarget(member);
    setProjectRenameTitle(member.name);
  }, []);

  const openProjectGroupingDialog = useCallback(
    (member: SidebarProjectGroupMember) => {
      const overrideKey = deriveProjectGroupingOverrideKey(member);
      setProjectGroupingTarget(member);
      setProjectGroupingSelection(
        projectGroupingSettings.sidebarProjectGroupingOverrides?.[overrideKey] ?? "inherit",
      );
    },
    [projectGroupingSettings.sidebarProjectGroupingOverrides],
  );

  const removeProject = useCallback(
    async (member: SidebarProjectGroupMember, options: { force?: boolean } = {}): Promise<void> => {
      const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
      const draftStore = useComposerDraftStore.getState();
      const projectDraftThread = draftStore.getDraftThreadByProjectRef(memberProjectRef);
      if (projectDraftThread) {
        draftStore.clearDraftThread(projectDraftThread.draftId);
      }
      draftStore.clearProjectDraftThreadId(memberProjectRef);

      const projectApi = readEnvironmentApi(member.environmentId);
      if (!projectApi) {
        throw new Error("Project API unavailable.");
      }

      await projectApi.orchestration.dispatchCommand({
        type: "project.delete",
        commandId: newCommandId(),
        projectId: member.id,
        ...(options.force === true ? { force: true } : {}),
      });
    },
    [],
  );

  const handleRemoveProject = useCallback(
    async (member: SidebarProjectGroupMember) => {
      const api = readLocalApi();
      if (!api) {
        return;
      }

      const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
      const memberThreads = selectSidebarThreadsForProjectRefs(useStore.getState(), [
        memberProjectRef,
      ]);
      if (memberThreads.length > 0) {
        const warningToastId = toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Project isn't empty",
            description: "Delete all threads in this project before removing it.",
            actionVariant: "destructive",
            actionProps: {
              children: "Delete anyway",
              onClick: () => {
                void (async () => {
                  toastManager.close(warningToastId);
                  await new Promise<void>((resolve) => {
                    window.setTimeout(resolve, 180);
                  });

                  const latestProjectThreads = selectSidebarThreadsForProjectRefs(
                    useStore.getState(),
                    [memberProjectRef],
                  );
                  const confirmed = await api.dialogs.confirm(
                    latestProjectThreads.length > 0
                      ? [
                          `Remove project "${member.name}" and delete its ${latestProjectThreads.length} thread${
                            latestProjectThreads.length === 1 ? "" : "s"
                          }?`,
                          `Path: ${member.cwd}`,
                          ...(member.environmentLabel
                            ? [`Environment: ${member.environmentLabel}`]
                            : []),
                          "This permanently clears conversation history for those threads.",
                          "This removes only this project entry.",
                          "This action cannot be undone.",
                        ].join("\n")
                      : [
                          `Remove project "${member.name}"?`,
                          `Path: ${member.cwd}`,
                          ...(member.environmentLabel
                            ? [`Environment: ${member.environmentLabel}`]
                            : []),
                          "This removes only this project entry.",
                        ].join("\n"),
                  );
                  if (!confirmed) {
                    return;
                  }

                  await removeProject(member, { force: true });
                })().catch((error) => {
                  console.error("Failed to remove project", {
                    projectId: member.id,
                    environmentId: member.environmentId,
                    error,
                  });
                  toastManager.add(
                    failureNotice({
                      title: `Couldn't remove "${member.name}"`,
                      error,
                    }),
                  );
                });
              },
            },
          }),
        );
        return;
      }

      const message = [
        `Remove project "${member.name}"?`,
        `Path: ${member.cwd}`,
        ...(member.environmentLabel ? [`Environment: ${member.environmentLabel}`] : []),
        "This removes only this project entry.",
      ].join("\n");
      const confirmed = await api.dialogs.confirm(message);
      if (!confirmed) {
        return;
      }

      try {
        await removeProject(member);
      } catch (error) {
        console.error("Failed to remove project", {
          projectId: member.id,
          environmentId: member.environmentId,
          error,
        });
        toastManager.add(
          failureNotice({
            title: `Couldn't remove "${member.name}"`,
            error,
          }),
        );
      }
    },
    [removeProject],
  );

  const showProjectContextMenu = useCallback(
    (project: SidebarProjectSnapshot, position: { x: number; y: number }) => {
      // The General Chats system project is server-managed: rename, grouping,
      // path, and removal do not apply (the server rejects them anyway).
      if (project.kind === "general-chat") {
        return;
      }
      void (async () => {
        const api = readLocalApi();
        if (!api) return;

        const actionHandlers = new Map<string, () => Promise<void> | void>();
        const makeLeaf = (
          action: "rename" | "grouping" | "copy-path" | "delete",
          member: SidebarProjectGroupMember,
          options?: { destructive?: boolean },
        ): ContextMenuItem<string> => {
          const id = `${action}:${member.physicalProjectKey}`;
          actionHandlers.set(id, () => {
            switch (action) {
              case "rename":
                openProjectRenameDialog(member);
                return;
              case "grouping":
                openProjectGroupingDialog(member);
                return;
              case "copy-path":
                void copyWithNotice(member.cwd, "path");
                return;
              case "delete":
                return handleRemoveProject(member);
            }
          });

          return {
            id,
            label: formatProjectMemberActionLabel(member, project.groupedProjectCount),
            ...(options?.destructive ? { destructive: true } : {}),
          };
        };

        const buildTargetedItem = (
          action: "rename" | "grouping" | "copy-path" | "delete",
          label: string,
          options?: { destructive?: boolean },
        ): ContextMenuItem<string> => {
          if (project.memberProjects.length === 1) {
            const singleMember = project.memberProjects[0]!;
            return {
              ...makeLeaf(action, singleMember, options),
              label,
            };
          }

          return {
            id: `${action}:submenu`,
            label,
            children: project.memberProjects.map((member) => makeLeaf(action, member, options)),
          };
        };

        // Offered only where another computer could take a copy; the copy
        // it starts from is the one on this app's own computer when it can.
        const setupSource = readProjectSetupSourceAmong(project.memberProjects);
        if (setupSource !== null) {
          actionHandlers.set(SET_UP_ELSEWHERE_ITEM_ID, () =>
            openProjectSetupDialog({ project: setupSource }),
          );
        }
        // The brief opens on this app's own computer's copy when it keeps
        // briefs, else on the first copy that does; saving reaches the rest.
        const primaryId = readPrimaryEnvironmentDescriptor()?.environmentId;
        const briefMember =
          project.memberProjects
            .filter(
              (member) =>
                readEnvironmentDescriptor(member.environmentId)?.capabilities.projectContext ===
                true,
            )
            .toSorted(
              (left, right) =>
                Number(right.environmentId === primaryId) -
                Number(left.environmentId === primaryId),
            )[0] ?? null;
        if (briefMember !== null) {
          actionHandlers.set(PROJECT_BRIEF_ITEM_ID, async () => {
            setMenuOpen(false);
            await navigate(projectBriefLocation(briefMember));
          });
        }
        // Both show for copies that differ, so either way is one step from there.
        const members = project.memberProjects;
        const canMute = members.some((member) => member.phoneAlertsMuted !== true);
        const canUnmute = members.some((member) => member.phoneAlertsMuted === true);
        actionHandlers.set(MUTE_ALERTS_ITEM_ID, () => setProjectPhoneAlertsMuted(members, true));
        actionHandlers.set(UNMUTE_ALERTS_ITEM_ID, () => setProjectPhoneAlertsMuted(members, false));

        // The lead chat lives per computer: each copy can have its own.
        const leadMembers = members.filter((member) =>
          environmentSupportsProjectLead(member.environmentId),
        );
        const leadLeaf = (member: SidebarProjectGroupMember) => {
          const leadRef = projectLeadRef(useStore.getState(), member);
          const id = `lead:${member.physicalProjectKey}`;
          actionHandlers.set(id, async () => {
            // It takes you to a thread: the project list closes behind it.
            setMenuOpen(false);
            const target = leadRef ?? (await createLeadChat(member));
            if (target !== null) {
              await navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(target),
              });
            }
          });
          return { id, opens: leadRef !== null };
        };
        const leadItems: ContextMenuItem<string>[] = [];
        // Starting one where agents can't start threads would give a lead
        // that can start nothing: offered, greyed out, with the reason.
        const newLeadItem = (member: SidebarProjectGroupMember, label: string) => {
          const refusal = leadSettingRefusal(member.environmentId);
          return refusal === null
            ? { label }
            : {
                label: `${label}: ${refusal.charAt(0).toLowerCase()}${refusal.slice(1).replace(/\.$/, "")}`,
                disabled: true,
              };
        };
        if (leadMembers.length === 1) {
          const leaf = leadLeaf(leadMembers[0]!);
          leadItems.push({
            id: leaf.id,
            ...(leaf.opens
              ? { label: "Open lead chat" }
              : newLeadItem(leadMembers[0]!, "New lead chat")),
          });
        } else if (leadMembers.length > 1) {
          leadItems.push({
            id: "lead:submenu",
            label: "Lead chat",
            children: leadMembers.map((member) => {
              const leaf = leadLeaf(member);
              const where = formatProjectMemberActionLabel(member, project.groupedProjectCount);
              return {
                id: leaf.id,
                ...(leaf.opens
                  ? { label: `Open: ${where}` }
                  : newLeadItem(member, `New: ${where}`)),
              };
            }),
          });
        }

        const clicked = await api.contextMenu.show(
          [
            ...leadItems,
            {
              ...buildTargetedItem("rename", "Rename project"),
              ...(leadItems.length > 0 ? { separatorBefore: true } : {}),
            },
            buildTargetedItem("grouping", "Project grouping…"),
            buildTargetedItem("copy-path", "Copy Project Path"),
            ...(briefMember !== null
              ? [{ id: PROJECT_BRIEF_ITEM_ID, label: PROJECT_BRIEF_MENU_LABEL }]
              : []),
            ...(setupSource !== null
              ? [{ id: SET_UP_ELSEWHERE_ITEM_ID, label: "Set up on another computer…" }]
              : []),
            ...(canMute ? [{ id: MUTE_ALERTS_ITEM_ID, label: "Mute phone alerts" }] : []),
            ...(canUnmute ? [{ id: UNMUTE_ALERTS_ITEM_ID, label: "Unmute phone alerts" }] : []),
            buildTargetedItem("delete", "Remove project", { destructive: true }),
          ],
          position,
        );

        if (!clicked) {
          return;
        }

        await actionHandlers.get(clicked)?.();
      })();
    },
    [handleRemoveProject, navigate, openProjectGroupingDialog, openProjectRenameDialog],
  );

  const closeProjectRenameDialog = useCallback(() => {
    setProjectRenameTarget(null);
    setProjectRenameTitle("");
  }, []);

  const submitProjectRename = useCallback(async () => {
    if (!projectRenameTarget) {
      return;
    }

    const trimmed = projectRenameTitle.trim();
    if (trimmed.length === 0) {
      toastManager.add({ type: "warning", title: "Project title can't be empty" });
      return;
    }

    if (trimmed === projectRenameTarget.name) {
      closeProjectRenameDialog();
      return;
    }

    const api = readEnvironmentApi(projectRenameTarget.environmentId);
    if (!api) {
      addComputerNotConnectedNotice({
        environmentId: projectRenameTarget.environmentId,
        failure: "Couldn't rename the project",
      });
      return;
    }

    try {
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId: projectRenameTarget.id,
        title: trimmed,
      });
      closeProjectRenameDialog();
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't rename the project",
          error,
        }),
      );
    }
  }, [closeProjectRenameDialog, projectRenameTarget, projectRenameTitle]);

  const closeProjectGroupingDialog = useCallback(() => {
    setProjectGroupingTarget(null);
    setProjectGroupingSelection("inherit");
  }, []);

  const saveProjectGroupingPreference = useCallback(() => {
    if (!projectGroupingTarget) {
      return;
    }

    const overrideKey = deriveProjectGroupingOverrideKey(projectGroupingTarget);
    const nextOverrides = { ...projectGroupingSettings.sidebarProjectGroupingOverrides };
    if (projectGroupingSelection === "inherit") {
      delete nextOverrides[overrideKey];
    } else {
      nextOverrides[overrideKey] = projectGroupingSelection;
    }
    updateSettings({ sidebarProjectGroupingOverrides: nextOverrides });
    closeProjectGroupingDialog();
  }, [
    closeProjectGroupingDialog,
    projectGroupingSelection,
    projectGroupingSettings.sidebarProjectGroupingOverrides,
    projectGroupingTarget,
    updateSettings,
  ]);

  const showProjectContextMenuAt = useCallback(
    (projectKey: string, position: { x: number; y: number }) => {
      const project = projectByKey.get(projectKey);
      if (!project) return;
      showProjectContextMenu(project, position);
    },
    [projectByKey, showProjectContextMenu],
  );
  const handleProjectContextMenu = useCallback(
    (event: React.MouseEvent, projectKey: string) => {
      event.preventDefault();
      showProjectContextMenuAt(projectKey, { x: event.clientX, y: event.clientY });
    },
    [showProjectContextMenuAt],
  );

  const scopedProjects = useMemo(
    () =>
      scopedProjectKeys.flatMap((key) => {
        const project = projectByKey.get(key);
        return project ? [project] : [];
      }),
    [projectByKey, scopedProjectKeys],
  );
  const soleScopedProject = scopedProjects.length === 1 ? scopedProjects[0]! : null;

  const projectMenu = (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger
        data-testid="inbox-scope-trigger"
        // The same quiet surface as the search bar above it (paired
        // chevrons say it is a picker), unlike the flat icon buttons beside it.
        className={cn(SIDEBAR_LIST_FIELD_CLASS, "flex-1 text-xs")}
        // Right-clicking the trigger addresses the project you are scoped
        // to, so the menu is not the only way in. With several picked
        // there is no one project it could mean.
        onContextMenu={(event: React.MouseEvent) => {
          if (soleScopedProject) {
            handleProjectContextMenu(event, soleScopedProject.projectKey);
          }
        }}
      >
        {scopedProjects.length > 0 ? (
          // Side by side rather than overlapped: a project icon is a logo,
          // and a stack would clip all but the first.
          <span className="flex shrink-0 items-center gap-0.5">
            {scopedProjects.slice(0, TRIGGER_FAVICON_LIMIT).map((project) => (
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
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" anchor={controlsRow} className="w-(--anchor-width)">
        {showProjectSearch ? (
          <MenuFilterInput
            data-testid="inbox-scope-search"
            aria-label="Find a project"
            placeholder="Find a project"
          />
        ) : null}
        <MenuList>
          {/* A search finds projects, never these two: "all" must not land on
              All projects ahead of a project named Alloy. They step aside
              while one is typed. */}
          {searching ? null : (
            <MenuItem
              data-testid="inbox-scope-all"
              className={cn(
                SCOPE_ITEM_CLASS_NAME,
                scopedProjectKeys.length === 0 && SCOPE_ITEM_SELECTED,
              )}
              onClick={() => {
                onScopeChange([]);
              }}
            >
              <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
              <span className="min-w-0 flex-1 truncate">All projects</span>
            </MenuItem>
          )}
          {options.map((option) => {
            const project = projectByKey.get(option.key);
            const picked = scopedProjectKeys.includes(option.key);
            return (
              <MenuCheckboxItem
                key={option.key}
                variant="fill"
                // The name alone is what a search matches, not "Only" or the count.
                label={option.label}
                checked={picked}
                onCheckedChange={() => {
                  onToggleScopeProject(option.key);
                }}
                data-testid={`inbox-scope-${option.key}`}
                className="group/scope-item"
                // Right-click keeps working; the button is the discoverable half.
                onContextMenu={(event: React.MouseEvent) => {
                  handleProjectContextMenu(event, option.key);
                }}
              >
                {project ? (
                  <ProjectFavicon
                    cwd={project.cwd}
                    environmentId={project.environmentId}
                    name={project.displayName}
                    className="size-3.5 shrink-0"
                  />
                ) : (
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                )}
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="min-w-0 truncate">{option.label}</span>
                  {picked ? <CheckIcon aria-hidden className="size-3 shrink-0" /> : null}
                  {project?.memberProjects.some((member) => member.phoneAlertsMuted === true) ? (
                    <BellOffIcon
                      role="img"
                      data-testid={`inbox-scope-muted-${option.key}`}
                      aria-label={
                        project.memberProjects.every((member) => member.phoneAlertsMuted === true)
                          ? "Phone alerts muted"
                          : "Phone alerts muted on some computers"
                      }
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  ) : null}
                </span>
                {/* The fast switch: toggling is the click, so jumping to one
                    project is its own small button. It and the manage button
                    show on the highlighted row only (always, on touch), so the
                    other rows keep their width for names. Absent on the one
                    project already showing alone, where it would do nothing. */}
                {picked && scopedProjectKeys.length === 1 ? null : (
                  <button
                    type="button"
                    data-testid={`inbox-scope-only-${option.key}`}
                    aria-label={`Show only ${option.label}`}
                    className="hidden h-5 shrink-0 cursor-pointer items-center rounded-sm px-1.5 text-[11px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-ring group-data-highlighted/scope-item:inline-flex pointer-coarse:inline-flex"
                    onKeyDown={keepActivationKeys}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onScopeChange([option.key]);
                      setMenuOpen(false);
                    }}
                  >
                    Only
                  </button>
                )}
                {option.needsYouCount > 0 ? (
                  <span className="shrink-0 font-mono text-[10px] text-amber-600 dark:text-amber-300/90">
                    {option.needsYouCount}
                  </span>
                ) : null}
                <button
                  type="button"
                  data-testid={`inbox-scope-actions-${option.key}`}
                  aria-label={`Manage ${option.label}`}
                  className="-mr-1 hidden size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 hover:text-foreground focus-ring group-data-highlighted/scope-item:inline-flex pointer-coarse:inline-flex"
                  onKeyDown={keepActivationKeys}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    showProjectContextMenuAt(option.key, {
                      x: Math.round(rect.right),
                      y: Math.round(rect.bottom),
                    });
                  }}
                >
                  <EllipsisIcon className="size-3.5" />
                </button>
              </MenuCheckboxItem>
            );
          })}
          {searching ? null : (
            <>
              <MenuSeparator />
              <MenuItem onClick={() => onAddProject()}>
                <FolderPlusIcon />
                <span className="min-w-0 flex-1 truncate">Add project…</span>
              </MenuItem>
            </>
          )}
        </MenuList>
        {showProjectSearch ? <MenuEmpty>No matching projects</MenuEmpty> : null}
      </MenuPopup>
    </Menu>
  );

  return (
    <>
      <div className={onSearch ? "shrink-0 px-3 pt-3 pb-1" : "px-3 pt-2 pb-2"}>
        <div ref={setControlsRow} className="flex items-center gap-1">
          {showProjectSearch ? (
            <MenuFilterProvider autoHighlight value={projectQuery} onValueChange={setProjectQuery}>
              {projectMenu}
            </MenuFilterProvider>
          ) : (
            projectMenu
          )}
          {onSearch ? (
            <Tooltip>
              <TooltipTrigger
                delay={0}
                render={
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-label="Search"
                    data-testid="command-palette-trigger"
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-ring phone:size-8"
                    onClick={onSearch}
                  />
                }
              >
                <SearchIcon className="size-3.5 phone:size-4" />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                <ChromeTooltip label="Search" shortcut={searchShortcutLabel} />
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <InboxViewMenu
            environmentOptions={environmentOptions}
            disconnectedComputers={disconnectedComputers}
            onConnectComputer={onConnectComputer}
            scopedEnvironmentId={scopedEnvironmentId}
            onEnvironmentScopeChange={onEnvironmentScopeChange}
            roomsOnly={roomsOnly}
            onRoomsOnlyChange={onRoomsOnlyChange}
            grouping={grouping}
            onGroupingChange={onGroupingChange}
            sort={sort}
            onSortChange={onSortChange}
            onResetCustomOrder={onResetCustomOrder}
          />
          <Tooltip>
            <TooltipTrigger
              delay={0}
              render={
                <button
                  type="button"
                  aria-label="Add project"
                  data-testid="sidebar-add-project-trigger"
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-sidebar-accent/60 hover:text-foreground focus-ring phone:size-8"
                  onClick={(event) => onAddProject(event.currentTarget)}
                />
              }
            >
              <FolderPlusIcon className="size-3.5 phone:size-4" />
            </TooltipTrigger>
            <TooltipPopup side="bottom">Add project</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      <Dialog
        open={projectRenameTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectRenameDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Rename project</DialogTitle>
            <DialogDescription>
              {projectRenameTarget
                ? `Update the title for ${projectRenameTarget.cwd}.`
                : "Update the project title."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Project title</span>
              <Input
                aria-label="Project title"
                value={projectRenameTitle}
                onChange={(event) => setProjectRenameTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitProjectRename();
                  }
                }}
              />
            </div>
            {projectRenameTarget?.environmentLabel ? (
              <p className="text-xs text-muted-foreground">
                Environment: {projectRenameTarget.environmentLabel}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectRenameDialog}>
              Cancel
            </Button>
            <Button onClick={() => void submitProjectRename()}>Save</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={projectGroupingTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectGroupingDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Project grouping</DialogTitle>
            <DialogDescription>
              {projectGroupingTarget
                ? `Choose how ${projectGroupingTarget.cwd} should be grouped in the sidebar.`
                : "Choose how this project should be grouped in the sidebar."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Grouping rule</span>
              <Select
                value={projectGroupingSelection}
                onValueChange={(value) => {
                  if (
                    value === "inherit" ||
                    value === "repository" ||
                    value === "repository_path" ||
                    value === "separate"
                  ) {
                    setProjectGroupingSelection(value);
                  }
                }}
              >
                <SelectTrigger className="w-full" aria-label="Project grouping rule">
                  <SelectValue>
                    {projectGroupingSelection === "inherit"
                      ? `Use global default (${PROJECT_GROUPING_MODE_LABELS[projectGroupingSettings.sidebarProjectGroupingMode]})`
                      : PROJECT_GROUPING_MODE_LABELS[projectGroupingSelection]}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="inherit">Use global default</SelectItem>
                  <SelectItem value="repository">
                    {PROJECT_GROUPING_MODE_LABELS.repository}
                  </SelectItem>
                  <SelectItem value="repository_path">
                    {PROJECT_GROUPING_MODE_LABELS.repository_path}
                  </SelectItem>
                  <SelectItem value="separate">{PROJECT_GROUPING_MODE_LABELS.separate}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">
              {projectGroupingSelection === "inherit"
                ? projectGroupingModeDescription(projectGroupingSettings.sidebarProjectGroupingMode)
                : projectGroupingModeDescription(projectGroupingSelection)}
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectGroupingDialog}>
              Cancel
            </Button>
            <Button onClick={saveProjectGroupingPreference}>Save</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});

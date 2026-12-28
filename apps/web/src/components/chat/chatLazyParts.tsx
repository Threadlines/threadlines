/**
 * The parts of a chat it can show itself without: menus, dialogs, the
 * new-thread screen, and cards few threads have. Each is a chunk of its own, so
 * a chat opens without downloading it. AppShellIdlePreloads fetches them all
 * once the app has painted (preloadChatParts), after which they render exactly
 * as if they had come with the chat. Before that, or on a slow connection,
 * each holds its place and appears when its code does.
 */
import { AGENT_PAGE_COLUMN_WIDTH } from "@threadlines/shared/agentPages";
import { type ComponentProps, Suspense, useLayoutEffect, useRef, useState } from "react";

import { lazyWithPreload } from "../../lib/lazyWithPreload";
import { cn } from "../../lib/utils";
import { DialogLoading, lazyDialog } from "../lazyDialog";
import { Spinner } from "../ui/spinner";
import { estimateAgentPageRowHeight } from "./agentPageRow.logic";
import { MCP_APP_CARD_ESTIMATED_PX } from "./mcpAppClient";

function PartLoading({ className }: { readonly className?: string }) {
  return (
    <div className={cn("flex items-center justify-center text-muted-foreground", className)}>
      <Spinner className="size-4" />
    </div>
  );
}

// Menus and popups -----------------------------------------------------------

const modelPickerSettings = lazyWithPreload(() =>
  import("./ModelPickerSettings").then((module) => module.ModelPickerSettings),
);
const roomAgentsBar = lazyWithPreload(() =>
  import("./RoomAgentsBar").then((module) => module.RoomAgentsBar),
);
// The picker arrives with the two pieces it may hold, so one of them joining a
// picker that is already open never puts the picker back to loading.
const modelPicker = lazyWithPreload(async () => {
  const [{ ModelPickerContent }] = await Promise.all([
    import("./ModelPickerContent"),
    modelPickerSettings.preload(),
    roomAgentsBar.preload(),
  ]);
  return ModelPickerContent;
});

export const LazyModelPickerSettings = modelPickerSettings.Component;
export const LazyRoomAgentsBar = roomAgentsBar.Component;

export function LazyModelPickerContent(props: ComponentProps<typeof modelPicker.Component>) {
  return (
    <Suspense
      fallback={
        <PartLoading
          className={
            props.variant === "sheet"
              ? "h-90 w-full"
              : "h-72 max-h-(--available-height) w-screen max-w-[26rem] rounded-lg border bg-popover shadow-lg/5"
          }
        />
      }
    >
      <modelPicker.Component {...props} />
    </Suspense>
  );
}

const projectCrumbMenuItems = lazyWithPreload(() =>
  import("./ProjectCrumbMenuItems").then((module) => module.ProjectCrumbMenuItems),
);

export function LazyProjectCrumbMenuItems(
  props: ComponentProps<typeof projectCrumbMenuItems.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-24" />}>
      <projectCrumbMenuItems.Component {...props} />
    </Suspense>
  );
}

const threadActivityPanel = lazyWithPreload(() =>
  import("./ThreadActivityPanel").then((module) => module.ThreadActivityPanel),
);

export function LazyThreadActivityPanel(
  props: ComponentProps<typeof threadActivityPanel.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-24" />}>
      <threadActivityPanel.Component {...props} />
    </Suspense>
  );
}

const queuedMessageDetail = lazyWithPreload(() =>
  import("./QueuedMessageDetail").then((module) => module.QueuedMessageDetail),
);

export function LazyQueuedMessageDetail(
  props: ComponentProps<typeof queuedMessageDetail.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-20 w-56" />}>
      <queuedMessageDetail.Component {...props} />
    </Suspense>
  );
}

// Dialogs --------------------------------------------------------------------

const addSecondAgentDialog = lazyWithPreload(() =>
  import("./AddSecondAgentDialog").then((module) => module.AddSecondAgentDialog),
);

/** Mounted only while it is open. */
export function LazyAddSecondAgentDialog(
  props: ComponentProps<typeof addSecondAgentDialog.Component>,
) {
  return (
    <Suspense fallback={<DialogLoading onClose={() => props.onOpenChange(false)} />}>
      <addSecondAgentDialog.Component {...props} />
    </Suspense>
  );
}

const roomRemovalDialog = lazyWithPreload(() =>
  import("./RoomRemovalDialog").then((module) => module.RoomRemovalDialog),
);

/** Mounted only while it is open. */
export function LazyRoomRemovalDialog(props: ComponentProps<typeof roomRemovalDialog.Component>) {
  return (
    <Suspense fallback={<DialogLoading onClose={props.onClose} />}>
      <roomRemovalDialog.Component {...props} />
    </Suspense>
  );
}

const projectChecksDialog = lazyDialog(() =>
  import("../ProjectChecksDialog").then((module) => module.ProjectChecksDialog),
);
const projectCheckSwitchesDialog = lazyDialog(() =>
  import("../ProjectCheckSwitchesDialog").then((module) => module.ProjectCheckSwitchesDialog),
);
const worktreePortsDialog = lazyDialog(() =>
  import("../WorktreePortsDialog").then((module) => module.WorktreePortsDialog),
);

export const LazyProjectChecksDialog = projectChecksDialog.Component;
export const LazyProjectCheckSwitchesDialog = projectCheckSwitchesDialog.Component;
export const LazyWorktreePortsDialog = worktreePortsDialog.Component;

// Screens --------------------------------------------------------------------

const draftEmptyState = lazyWithPreload(() =>
  import("./DraftEmptyState").then((module) => module.DraftEmptyState),
);

/** For the thread page only: the pages that open on this screen bring it with them. */
export function LazyDraftEmptyState(props: ComponentProps<typeof draftEmptyState.Component>) {
  return (
    <Suspense fallback={null}>
      <draftEmptyState.Component {...props} />
    </Suspense>
  );
}

const noActiveThreadBody = lazyWithPreload(() =>
  import("../NoActiveThreadState").then((module) => module.NoActiveThreadBody),
);

export function LazyNoActiveThreadBody() {
  return (
    <Suspense fallback={<div className="min-h-0 min-w-0 flex-1 bg-background" />}>
      <noActiveThreadBody.Component />
    </Suspense>
  );
}

// Cards ----------------------------------------------------------------------

const agentPageRow = lazyWithPreload(() =>
  import("./AgentPageRow").then((module) => module.AgentPageRow),
);

type AgentPageRowProps = ComponentProps<typeof agentPageRow.Component>;

/** As tall as the page is expected to be, so the rows below it stay put. */
function AgentPageRowLoading(props: Pick<AgentPageRowProps, "page" | "updated">) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(AGENT_PAGE_COLUMN_WIDTH);
  useLayoutEffect(() => {
    if (boxRef.current) setWidth(boxRef.current.clientWidth);
  }, []);
  return (
    <div
      ref={boxRef}
      aria-busy="true"
      style={{ height: estimateAgentPageRowHeight(props, width) }}
    />
  );
}

export function LazyAgentPageRow(props: AgentPageRowProps) {
  return (
    <Suspense fallback={<AgentPageRowLoading page={props.page} updated={props.updated} />}>
      <agentPageRow.Component {...props} />
    </Suspense>
  );
}

const mcpAppSidePanel = lazyWithPreload(() =>
  import("./McpAppCard").then((module) => module.McpAppSidePanel),
);
const mcpAppCard = lazyWithPreload(() => {
  void mcpAppSidePanel.preload();
  return import("./McpAppCard").then((module) => module.McpAppCard);
});

export function LazyMcpAppCard(props: ComponentProps<typeof mcpAppCard.Component>) {
  return (
    <Suspense
      fallback={<div className="surface-group" style={{ height: MCP_APP_CARD_ESTIMATED_PX }} />}
    >
      <mcpAppCard.Component {...props} />
    </Suspense>
  );
}

/** Only an app's card opens this panel, so it arrives with the card. */
export const LazyMcpAppSidePanel = mcpAppSidePanel.WhenLoaded;

const codexInlineVisualization = lazyWithPreload(() =>
  import("./CodexInlineVisualization").then((module) => module.CodexInlineVisualization),
);

export function LazyCodexInlineVisualization(
  props: ComponentProps<typeof codexInlineVisualization.Component>,
) {
  return (
    <Suspense
      fallback={
        // As tall as the visualization's own loading state.
        <div
          className="my-3 h-60 w-full border-y border-border bg-muted/25"
          data-chat-find-ignore=""
        />
      }
    >
      <codexInlineVisualization.Component {...props} />
    </Suspense>
  );
}

const threadActionRequestCard = lazyWithPreload(() =>
  import("./ThreadActionRequestCard").then((module) => module.ThreadActionRequestCard),
);

export function LazyThreadActionRequestCard(
  props: ComponentProps<typeof threadActionRequestCard.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-24" />}>
      <threadActionRequestCard.Component {...props} />
    </Suspense>
  );
}

const computerApprovalCard = lazyWithPreload(() =>
  import("../computer/ComputerApprovalCard").then((module) => module.ComputerApprovalCard),
);

export function LazyComputerApprovalCard(
  props: ComponentProps<typeof computerApprovalCard.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-24" />}>
      <computerApprovalCard.Component {...props} />
    </Suspense>
  );
}

const settingsChangePanel = lazyWithPreload(() =>
  import("./ComposerSettingsChangePanel").then((module) => module.ComposerSettingsChangePanel),
);

export function LazyComposerSettingsChangePanel(
  props: ComponentProps<typeof settingsChangePanel.Component>,
) {
  return (
    <Suspense fallback={<PartLoading className="h-28" />}>
      <settingsChangePanel.Component {...props} />
    </Suspense>
  );
}

/**
 * Fetches every part, those most likely wanted next first, and one at a time so
 * a slow connection keeps room for the chat itself. Never rejects.
 */
export async function preloadChatParts(): Promise<void> {
  for (const part of [
    modelPicker,
    computerApprovalCard,
    threadActionRequestCard,
    settingsChangePanel,
    queuedMessageDetail,
    agentPageRow,
    mcpAppCard,
    codexInlineVisualization,
    threadActivityPanel,
    projectCrumbMenuItems,
    draftEmptyState,
    addSecondAgentDialog,
    roomRemovalDialog,
    projectChecksDialog,
    projectCheckSwitchesDialog,
    worktreePortsDialog,
    noActiveThreadBody,
  ]) {
    await part.preload();
  }
}

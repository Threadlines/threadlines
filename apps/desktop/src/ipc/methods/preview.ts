import {
  DesktopPreviewAttachInputSchema,
  DesktopPreviewClickInputSchema,
  DesktopPreviewColorSchemeInputSchema,
  DesktopPreviewDiagnosticsControlInputSchema,
  DesktopPreviewDiagnosticsSchema,
  DesktopPreviewHistoryInfoSchema,
  DesktopPreviewHistoryNavigateInputSchema,
  DesktopPreviewLifecycleInputSchema,
  DesktopPreviewMemorySchema,
  DesktopPreviewDragInputSchema,
  DesktopPreviewDragResultSchema,
  DesktopPreviewNetworkBodyInputSchema,
  DesktopPreviewNetworkBodyResultSchema,
  DesktopPreviewViewportInputSchema,
  DesktopPreviewEvaluateInputSchema,
  DesktopPreviewMoveInputSchema,
  DesktopPreviewNavigationPolicyInputSchema,
  DesktopPreviewNavigationScopeInputSchema,
  DesktopPreviewPartitionSchema,
  DesktopPreviewProfileAssignmentSchema,
  DesktopPreviewProfileInputSchema,
  DesktopPreviewProfileSchema,
  DesktopPreviewScreenshotInputSchema,
  DesktopPreviewScreenshotSchema,
  DesktopPreviewSelectInputSchema,
  DesktopPreviewSetDialogResponseInputSchema,
  DesktopPreviewSetVisibilityInputSchema,
  DesktopPreviewSnapshotInputSchema,
  DesktopPreviewSnapshotSchema,
  DesktopPreviewTypeInputSchema,
  DesktopPreviewUploadInputSchema,
  DesktopPreviewStatusSchema,
  DesktopPreviewPickedElementSchema,
  DesktopPreviewAnnotateInputSchema,
  DesktopPreviewAuthPromptResolutionInputSchema,
  DesktopPreviewDrawingSchema,
  DesktopPreviewPointSchema,
  DesktopPreviewPickInputSchema,
  DesktopPreviewPressInputSchema,
  DesktopPreviewRevealInputSchema,
  DesktopPreviewScrollInputSchema,
  DesktopPreviewTargetSchema,
  DesktopPreviewWaitForInputSchema,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { powerMonitor } from "electron";

import * as PreviewAutomation from "../../preview/PreviewAutomation.ts";
import * as PreviewAuthPrompts from "../../preview/PreviewAuthPrompts.ts";
import * as PreviewLoopbackProxy from "../../preview/PreviewLoopbackProxy.ts";
import * as PreviewProfiles from "../../preview/PreviewProfiles.ts";
import * as PreviewScopes from "../../preview/PreviewScopes.ts";
import * as PreviewSession from "../../preview/PreviewSession.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const previewAttach = makeIpcMethod({
  channel: IpcChannels.PREVIEW_ATTACH_CHANNEL,
  payload: DesktopPreviewAttachInputSchema,
  result: DesktopPreviewStatusSchema,
  handler: Effect.fn("desktop.ipc.preview.attach")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.attach(input.webContentsId, {
      visible: input.visible,
      agentControlled: input.agentControlled,
    });
  }),
});

export const previewDetach = makeIpcMethod({
  channel: IpcChannels.PREVIEW_DETACH_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.detach")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.detach(input.webContentsId);
  }),
});

export const previewStatus = makeIpcMethod({
  channel: IpcChannels.PREVIEW_STATUS_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: DesktopPreviewStatusSchema,
  handler: Effect.fn("desktop.ipc.preview.status")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.status(input.webContentsId);
  }),
});

export const previewEvaluate = makeIpcMethod({
  channel: IpcChannels.PREVIEW_EVALUATE_CHANNEL,
  payload: DesktopPreviewEvaluateInputSchema,
  result: Schema.Unknown,
  handler: Effect.fn("desktop.ipc.preview.evaluate")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.evaluate(input);
  }),
});

export const previewSnapshot = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SNAPSHOT_CHANNEL,
  payload: DesktopPreviewSnapshotInputSchema,
  result: DesktopPreviewSnapshotSchema,
  handler: Effect.fn("desktop.ipc.preview.snapshot")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.snapshot(input);
  }),
});

export const previewHistoryInfo = makeIpcMethod({
  channel: IpcChannels.PREVIEW_HISTORY_INFO_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: DesktopPreviewHistoryInfoSchema,
  handler: Effect.fn("desktop.ipc.preview.historyInfo")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.historyInfo(input.webContentsId);
  }),
});

export const previewHistoryNavigate = makeIpcMethod({
  channel: IpcChannels.PREVIEW_HISTORY_NAVIGATE_CHANNEL,
  payload: DesktopPreviewHistoryNavigateInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.historyNavigate")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.historyNavigate(input);
  }),
});

export const previewSelect = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SELECT_CHANNEL,
  payload: DesktopPreviewSelectInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.select")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.select(input);
  }),
});

export const previewUpload = makeIpcMethod({
  channel: IpcChannels.PREVIEW_UPLOAD_CHANNEL,
  payload: DesktopPreviewUploadInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.upload")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.upload(input);
  }),
});

export const previewDiagnostics = makeIpcMethod({
  channel: IpcChannels.PREVIEW_DIAGNOSTICS_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: DesktopPreviewDiagnosticsSchema,
  handler: Effect.fn("desktop.ipc.preview.diagnostics")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.diagnostics(input.webContentsId);
  }),
});

export const previewDiagnosticsControl = makeIpcMethod({
  channel: IpcChannels.PREVIEW_DIAGNOSTICS_CONTROL_CHANNEL,
  payload: DesktopPreviewDiagnosticsControlInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.diagnosticsControl")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.diagnosticsControl(input);
  }),
});

export const previewNetworkBody = makeIpcMethod({
  channel: IpcChannels.PREVIEW_NETWORK_BODY_CHANNEL,
  payload: DesktopPreviewNetworkBodyInputSchema,
  result: DesktopPreviewNetworkBodyResultSchema,
  handler: Effect.fn("desktop.ipc.preview.networkBody")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.networkBody(input);
  }),
});

export const previewClick = makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLICK_CHANNEL,
  payload: DesktopPreviewClickInputSchema,
  result: DesktopPreviewPointSchema,
  handler: Effect.fn("desktop.ipc.preview.click")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.click(input);
  }),
});

export const previewMove = makeIpcMethod({
  channel: IpcChannels.PREVIEW_MOVE_CHANNEL,
  payload: DesktopPreviewMoveInputSchema,
  result: DesktopPreviewPointSchema,
  handler: Effect.fn("desktop.ipc.preview.move")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.move(input);
  }),
});

export const previewDrag = makeIpcMethod({
  channel: IpcChannels.PREVIEW_DRAG_CHANNEL,
  payload: DesktopPreviewDragInputSchema,
  result: DesktopPreviewDragResultSchema,
  handler: Effect.fn("desktop.ipc.preview.drag")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.drag(input);
  }),
});

export const previewType = makeIpcMethod({
  channel: IpcChannels.PREVIEW_TYPE_CHANNEL,
  payload: DesktopPreviewTypeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.type")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.type(input);
  }),
});

export const previewPress = makeIpcMethod({
  channel: IpcChannels.PREVIEW_PRESS_CHANNEL,
  payload: DesktopPreviewPressInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.press")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.press(input);
  }),
});

export const previewScroll = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SCROLL_CHANNEL,
  payload: DesktopPreviewScrollInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.scroll")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.scroll(input);
  }),
});

export const previewWaitFor = makeIpcMethod({
  channel: IpcChannels.PREVIEW_WAIT_FOR_CHANNEL,
  payload: DesktopPreviewWaitForInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.waitFor")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.waitFor(input);
  }),
});

export const previewScreenshot = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SCREENSHOT_CHANNEL,
  payload: DesktopPreviewScreenshotInputSchema,
  result: DesktopPreviewScreenshotSchema,
  handler: Effect.fn("desktop.ipc.preview.screenshot")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.screenshot(input);
  }),
});

export const previewOpenDevTools = makeIpcMethod({
  channel: IpcChannels.PREVIEW_OPEN_DEVTOOLS_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.openDevTools")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.openDevTools(input.webContentsId);
  }),
});

export const previewClearBrowsingData = makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLEAR_BROWSING_DATA_CHANNEL,
  payload: DesktopPreviewPartitionSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.clearBrowsingData")(function* (input) {
    const session = yield* PreviewSession.PreviewSession;
    yield* session.clearBrowsingData(input.partition);
  }),
});

export const previewSetColorScheme = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_COLOR_SCHEME_CHANNEL,
  payload: DesktopPreviewColorSchemeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setColorScheme")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setColorScheme(input.webContentsId, input.colorScheme);
  }),
});

export const previewSetLifecycle = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_LIFECYCLE_CHANNEL,
  payload: DesktopPreviewLifecycleInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setLifecycle")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setLifecycle(input.webContentsId, input.state);
  }),
});

export const previewSetVisibility = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_VISIBILITY_CHANNEL,
  payload: DesktopPreviewSetVisibilityInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setVisibility")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setVisibility(input.webContentsId, input.visible);
  }),
});

export const previewSetDialogResponse = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_DIALOG_RESPONSE_CHANNEL,
  payload: DesktopPreviewSetDialogResponseInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setDialogResponse")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setDialogResponse(input);
  }),
});

export const previewSetNavigationScope = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_NAVIGATION_SCOPE_CHANNEL,
  payload: DesktopPreviewNavigationScopeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setNavigationScope")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setNavigationScope(input.webContentsId, input.active);
  }),
});

export const previewMemory = makeIpcMethod({
  channel: IpcChannels.PREVIEW_MEMORY_CHANNEL,
  payload: Schema.Void,
  result: DesktopPreviewMemorySchema,
  handler: Effect.fn("desktop.ipc.preview.memory")(function* () {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.memory;
  }),
});

export const previewPickElement = makeIpcMethod({
  channel: IpcChannels.PREVIEW_PICK_ELEMENT_CHANNEL,
  payload: DesktopPreviewPickInputSchema,
  result: Schema.Array(DesktopPreviewPickedElementSchema),
  handler: Effect.fn("desktop.ipc.preview.pickElement")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.pickElement(input.webContentsId, input.colorScheme, input.mode);
  }),
});

export const previewCancelPick = makeIpcMethod({
  channel: IpcChannels.PREVIEW_CANCEL_PICK_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.cancelPick")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.cancelPick(input.webContentsId);
  }),
});

export const previewSetAnnotationMode = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_ANNOTATION_MODE_CHANNEL,
  payload: DesktopPreviewAnnotateInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setAnnotationMode")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setAnnotationMode(input.webContentsId, input.mode);
  }),
});

export const previewAwaitDrawing = makeIpcMethod({
  channel: IpcChannels.PREVIEW_AWAIT_DRAWING_CHANNEL,
  payload: DesktopPreviewTargetSchema,
  result: Schema.NullOr(DesktopPreviewDrawingSchema),
  handler: Effect.fn("desktop.ipc.preview.awaitDrawing")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.awaitDrawing(input.webContentsId);
  }),
});

export const previewRevealElement = makeIpcMethod({
  channel: IpcChannels.PREVIEW_REVEAL_ELEMENT_CHANNEL,
  payload: DesktopPreviewRevealInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.preview.revealElement")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    return yield* automation.revealElement(
      input.webContentsId,
      input.selector,
      input.containerPath,
    );
  }),
});

export const previewClearCache = makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLEAR_CACHE_CHANNEL,
  payload: DesktopPreviewPartitionSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.clearCache")(function* (input) {
    const session = yield* PreviewSession.PreviewSession;
    yield* session.clearCache(input.partition);
  }),
});

export const previewClearAllBrowsingData = makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLEAR_ALL_BROWSING_DATA_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.clearAllBrowsingData")(function* () {
    const profiles = yield* PreviewProfiles.PreviewProfiles;
    yield* profiles.clearAll;
  }),
});

export const previewProfilePartition = makeIpcMethod({
  channel: IpcChannels.PREVIEW_PROFILE_PARTITION_CHANNEL,
  payload: DesktopPreviewProfileInputSchema,
  result: DesktopPreviewProfileAssignmentSchema,
  handler: Effect.fn("desktop.ipc.preview.profilePartition")(function* (input) {
    const profiles = yield* PreviewProfiles.PreviewProfiles;
    const sessions = yield* PreviewSession.PreviewSession;
    const scopes = yield* PreviewScopes.PreviewScopes;
    const loopback = yield* PreviewLoopbackProxy.PreviewLoopbackProxy;
    const assignment = yield* profiles.profileFor(input);
    // Before the partition is handed out, so no page in it ever loads with
    // `localhost` pointing at the wrong computer. A shared partition is one
    // environment's, so every project in it agrees where that is.
    yield* loopback.route(
      yield* sessions.getSession(assignment.partition),
      input.loopbackTunnel === true ? input.environmentId : null,
    );
    if (assignment.partition !== assignment.scope) {
      scopes.issue(assignment.partition, assignment.scope);
    }
    return assignment;
  }),
});

export const systemIdleMs = makeIpcMethod({
  channel: IpcChannels.SYSTEM_IDLE_MS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Number,
  handler: () => Effect.sync(() => powerMonitor.getSystemIdleTime() * 1000),
});

export const previewListProfiles = makeIpcMethod({
  channel: IpcChannels.PREVIEW_LIST_PROFILES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopPreviewProfileSchema),
  handler: Effect.fn("desktop.ipc.preview.listProfiles")(function* () {
    const profiles = yield* PreviewProfiles.PreviewProfiles;
    return yield* profiles.list;
  }),
});

export const previewForgetProfile = makeIpcMethod({
  channel: IpcChannels.PREVIEW_FORGET_PROFILE_CHANNEL,
  payload: DesktopPreviewPartitionSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.forgetProfile")(function* (input) {
    const profiles = yield* PreviewProfiles.PreviewProfiles;
    yield* profiles.forget(input.partition);
  }),
});

export const previewSetNavigationPolicy = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_NAVIGATION_POLICY_CHANNEL,
  payload: DesktopPreviewNavigationPolicyInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setNavigationPolicy")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setNavigationPolicy(input.webContentsId, {
      allowAll: input.allowAll === true,
      approvedHosts: input.approvedDomains,
      trustedCertificates: input.trustedCertificates ?? [],
    });
  }),
});

export const previewSetViewport = makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_VIEWPORT_CHANNEL,
  payload: DesktopPreviewViewportInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setViewport")(function* (input) {
    const automation = yield* PreviewAutomation.PreviewAutomation;
    yield* automation.setViewport(input.webContentsId, {
      width: input.width,
      height: input.height,
      mobile: input.mobile,
    });
  }),
});

export const previewResolveAuthPrompt = makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTH_PROMPT_RESOLVE_CHANNEL,
  payload: DesktopPreviewAuthPromptResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.resolveAuthPrompt")(function* (input) {
    const authPrompts = yield* PreviewAuthPrompts.PreviewAuthPrompts;
    yield* authPrompts.resolve(input);
  }),
});

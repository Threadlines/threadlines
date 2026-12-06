import type {
  DesktopPreviewPermissionDecision,
  DesktopPreviewPermissionPromptRequest,
} from "@threadlines/contracts";
import { create } from "zustand";

interface BrowserPermissionStoreState {
  readonly prompts: ReadonlyArray<DesktopPreviewPermissionPromptRequest>;
  readonly addPrompt: (request: DesktopPreviewPermissionPromptRequest) => void;
  readonly dismissPrompt: (requestId: string) => void;
  readonly answerPrompt: (requestId: string, decision: DesktopPreviewPermissionDecision) => void;
  readonly reset: () => void;
}

/**
 * App-wide queue of pending loopback permission prompts so switching threads
 * while a prompt is unanswered never drops it or leaves the page hanging.
 */
export const useBrowserPermissionStore = create<BrowserPermissionStoreState>((set) => ({
  prompts: [],
  addPrompt: (request) =>
    set((state) => ({
      prompts: [...state.prompts.filter((entry) => entry.requestId !== request.requestId), request],
    })),
  dismissPrompt: (requestId) =>
    set((state) => {
      const next = state.prompts.filter((entry) => entry.requestId !== requestId);
      return next.length === state.prompts.length ? state : { prompts: next };
    }),
  answerPrompt: (requestId, decision) => {
    set((state) => ({
      prompts: state.prompts.filter((entry) => entry.requestId !== requestId),
    }));
    void window.desktopBridge?.resolvePreviewPermissionPrompt?.({ requestId, decision });
  },
  reset: () => set({ prompts: [] }),
}));

let subscriptionRefs = 0;
let activeCleanup: (() => void) | null = null;
let subscribedBridge: unknown = null;

/**
 * Reference-counted IPC subscription for loopback permission prompts. Mounted
 * at the app root by `BrowserHostLayer` (so switching threads never drops a
 * prompt) and also retained by `BrowserPanel` for standalone panel mounts/tests.
 */
export function retainBrowserPermissionSubscription(): () => void {
  const bridge = window.desktopBridge;
  if (subscriptionRefs > 0 && subscribedBridge !== bridge) {
    activeCleanup?.();
    activeCleanup = null;
  }
  subscriptionRefs += 1;
  if (activeCleanup === null && bridge?.onPreviewPermissionPrompt !== undefined) {
    const store = useBrowserPermissionStore.getState();
    const unsubPrompt = bridge.onPreviewPermissionPrompt((request) => {
      store.addPrompt(request);
    });
    const unsubDismiss =
      bridge.onPreviewPermissionPromptDismiss?.((event) => {
        store.dismissPrompt(event.requestId);
      }) ?? (() => {});
    subscribedBridge = bridge;
    activeCleanup = () => {
      unsubPrompt();
      unsubDismiss();
      subscribedBridge = null;
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    subscriptionRefs = Math.max(0, subscriptionRefs - 1);
    if (subscriptionRefs === 0 && activeCleanup !== null) {
      activeCleanup();
      activeCleanup = null;
    }
  };
}

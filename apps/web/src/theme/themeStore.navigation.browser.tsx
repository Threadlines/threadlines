import { MessageId, ThreadId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_VIEWPORT,
  LOCAL_ENVIRONMENT_ID,
  THREAD_ID,
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  mountChatView,
  registerChatViewSuiteHooks,
  waitForLayout,
} from "../components/ChatView.browser-harness";
import { chooseTheme } from "./themeStore";

describe("browser chrome on navigation", () => {
  registerChatViewSuiteHooks();

  it("keeps the built-in page fills when switching threads in the same shell", async () => {
    const other = ThreadId.make("thread-chrome");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-chrome"),
          targetText: "Chrome test",
        }),
        other,
      ),
    });
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    try {
      chooseTheme({ kind: "builtin", id: "light" });
      await waitForLayout();
      const root = document.documentElement;
      const fill = root.style.backgroundColor;
      expect(fill).not.toBe("");
      for (const element of [root, document.body]) {
        observer.observe(element, { attributeFilter: ["style"], attributeOldValue: true });
      }
      for (const threadId of [other, THREAD_ID]) {
        await mounted.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId },
        });
        await waitForLayout();
      }
      expect(changes.filter((change) => !change.oldValue?.includes(fill))).toHaveLength(0);
      expect(root.style.backgroundColor).toBe(fill);
      expect(document.body.style.backgroundColor).toBe(fill);
    } finally {
      observer.disconnect();
      await mounted.cleanup();
    }
  });
});

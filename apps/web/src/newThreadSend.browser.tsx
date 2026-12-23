import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import {
  NEW_THREAD_SEND_TIMEOUT_MS,
  requestNewThreadSend,
  useNewThreadSend,
} from "./newThreadSend";

const DRAFT = DraftId.make("draft-asked");

const PROMPT = "Fix the login page";

function Chat(props: { draftId: DraftId; ready: boolean; send: (prompt: string) => void }) {
  useNewThreadSend(props);
  return null;
}

describe("useNewThreadSend", () => {
  beforeEach(() => {
    useComposerDraftStore.getState().setPrompt(DRAFT, PROMPT);
  });

  afterEach(() => {
    vi.useRealTimers();
    useComposerDraftStore.getState().setPrompt(DRAFT, "");
  });

  it("sends once, from the chat it was asked of, when that chat can", async () => {
    const send = vi.fn();
    const sendElsewhere = vi.fn();
    requestNewThreadSend(DRAFT, PROMPT);
    const chats = (ready: boolean) => (
      <StrictMode>
        <Chat draftId={DraftId.make("draft-other")} ready send={sendElsewhere} />
        <Chat draftId={DRAFT} ready={ready} send={send} />
      </StrictMode>
    );
    const mounted = await render(chats(false));
    expect(send).not.toHaveBeenCalled();
    await mounted.rerender(chats(true));
    expect(send).toHaveBeenCalledExactlyOnceWith(PROMPT);

    // Leaving the chat and coming back finds nothing left to send.
    await mounted.unmount();
    await render(chats(true));
    expect(send).toHaveBeenCalledTimes(1);
    expect(sendElsewhere).not.toHaveBeenCalled();
  });

  it("sends nothing for someone who only comes back to the chat later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const send = vi.fn();
    requestNewThreadSend(DRAFT, PROMPT);
    vi.setSystemTime(Date.now() + NEW_THREAD_SEND_TIMEOUT_MS + 1);
    await render(<Chat draftId={DRAFT} ready send={send} />);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves words changed while the chat was getting ready to its Send button", async () => {
    const send = vi.fn();
    requestNewThreadSend(DRAFT, PROMPT);
    const mounted = await render(<Chat draftId={DRAFT} ready={false} send={send} />);
    useComposerDraftStore.getState().setPrompt(DRAFT, `${PROMPT}, and also`);
    await mounted.rerender(<Chat draftId={DRAFT} ready send={send} />);
    expect(send).not.toHaveBeenCalled();
  });
});

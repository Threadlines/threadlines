/** Exercise asynchronous field receipts and response races independently of the DOM. */
import {
  ApprovalRequestId,
  ThreadId,
  type ThreadInputDraft,
  type ThreadInputEdit,
  type ThreadInputEditResult,
  type UserInputQuestion,
} from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { LiveInputController, liveInputAnswers } from "./liveInputController";

const key = { threadId: ThreadId.make("thread"), requestId: ApprovalRequestId.make("request") };
const questions: UserInputQuestion[] = [
  { id: "title", header: "Title", question: "Which title?", options: [], multiSelect: false },
  {
    id: "extras",
    header: "Extras",
    question: "What else?",
    multiSelect: true,
    options: ["Photos", "Costs"].map((label) => ({ label, description: label })),
  },
];
const title = { questionId: "title", revision: 0, value: { text: "First" } };
const extras = { questionId: "extras", revision: 0, value: { choices: ["Photos"] } };
const open = (changes: Partial<ThreadInputDraft> = {}) => ({
  state: "open" as const,
  draft: { accessId: "allowed", revision: 0, fields: [title, extras], sending: false, ...changes },
});

function editor() {
  const complete: Array<(result: ThreadInputEditResult) => void> = [];
  const edit = vi.fn(
    (_input: ThreadInputEdit) =>
      new Promise<ThreadInputEditResult>((resolve) => complete.push(resolve)),
  );
  const respond = vi.fn<ConstructorParameters<typeof LiveInputController>[2]>(async () => {});
  const controller = new LiveInputController(key, edit, respond);
  controller.receive(open());
  return { controller, edit, complete, respond };
}

describe("live input", () => {
  it("requires a complete draft and serializes one choice as text and several as an array", () => {
    const answers = (draft: ThreadInputDraft) => liveInputAnswers(questions, draft);
    expect(answers(open({ fields: [title] }).draft)).toBeNull();
    expect(
      answers(open({ fields: [title, { ...extras, value: { choices: ["Missing"] } }] }).draft),
    ).toBeNull();
    expect(
      answers(open({ fields: [{ ...title, value: { text: "  " } }, extras] }).draft),
    ).toBeNull();
    expect(answers(open().draft)).toEqual({ title: "First", extras: "Photos" });
    expect(
      answers(
        open({
          fields: [
            { ...title, value: { text: "  One\ntwo  " } },
            { ...extras, value: { choices: ["Costs", "Photos"] } },
          ],
        }).draft,
      ),
    ).toEqual({ title: "One\ntwo", extras: ["Costs", "Photos"] });
  });

  it("coalesces per field and merges a newer stream before an older edit receipt", async () => {
    const { controller, edit, complete, respond } = editor();
    controller.change(title, { text: "A" });
    controller.change(title, { text: "AB" });
    controller.change(title, { text: "ABC" });
    controller.change(extras, { choices: ["Costs"] });
    expect(edit).toHaveBeenCalledTimes(2);
    const first = { ...title, revision: 1, value: { text: "A" } };
    const other = { ...extras, revision: 1, value: { choices: ["Costs"] } };
    const both = open({ revision: 2, fields: [first, other] });
    controller.receive(both);
    await controller.submit(controller.read(), questions, "send");
    expect(respond).not.toHaveBeenCalled();
    complete[1]!({ saved: true, current: both });
    complete[0]!({ saved: true, current: open({ revision: 1, fields: [first, extras] }) });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(3));
    expect(edit).toHaveBeenLastCalledWith({
      ...key,
      accessId: "allowed",
      field: { ...first, value: { text: "ABC" } },
    });
    expect(controller.read().remote).toEqual(both);
    const latest = open({
      revision: 3,
      fields: [{ ...first, revision: 2, value: { text: "ABC" } }, other],
    });
    controller.receive(latest);
    await controller.submit(controller.read(), questions, "send");
    expect(respond).not.toHaveBeenCalled();
    complete[2]!({ saved: true, current: latest });
    await vi.waitFor(() => expect(controller.read().local.size).toBe(0));
    expect(respond).not.toHaveBeenCalled();
    await controller.submit(controller.read(), questions, "send");
    await controller.submit(controller.read(), questions, "send");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...key,
        type: "thread.user-input.respond",
        inputVersion: { accessId: "allowed", revision: 3 },
        answers: { title: "ABC", extras: "Costs" },
      }),
    );
  });

  it("never replays a queued edit over a competing write, even after a successful receipt", async () => {
    const { controller, edit, complete, respond } = editor();
    controller.change(title, { text: "Mine" });
    controller.change(title, { text: "Mine too" });
    const theirs = { ...title, revision: 2, value: { text: "Theirs" } };
    controller.receive(open({ revision: 2, fields: [theirs, extras] }));
    complete[0]!({
      saved: true,
      current: open({
        revision: 1,
        fields: [{ ...title, revision: 1, value: { text: "Mine" } }, extras],
      }),
    });
    await Promise.resolve();
    expect(controller.read().local.size).toBe(0);
    expect(controller.read().notice).toMatch(/Another edit arrived first/);
    expect(controller.read().remote).toEqual(open({ revision: 2, fields: [theirs, extras] }));
    expect(respond).not.toHaveBeenCalled();
    const newer = open({
      revision: 3,
      fields: [{ ...theirs, revision: 3, value: { text: "Later" } }, extras],
    });
    expect(edit).toHaveBeenCalledOnce();
    controller.change(theirs, { text: "A deliberate update" });
    expect(edit).toHaveBeenLastCalledWith({
      ...key,
      accessId: "allowed",
      field: { ...title, revision: 2, value: { text: "A deliberate update" } },
    });
    complete[1]!({ saved: false, current: newer });
    await vi.waitFor(() => expect(controller.read().remote).toEqual(newer));
    expect(controller.read().local.size).toBe(0);
    expect(controller.read().notice).toMatch(/Another edit arrived first/);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(respond).not.toHaveBeenCalled();
  });

  it("does not overwrite a later field revision that matches a delayed receipt", async () => {
    const { controller, edit, complete } = editor();
    controller.change(title, { text: "Draft" });
    controller.change(title, { text: "Final" });
    const field = { ...title, revision: 1, value: { text: "Draft" } };
    controller.receive(open({ revision: 3, fields: [{ ...field, revision: 3 }, extras] }));
    complete[0]!({ saved: true, current: open({ revision: 1, fields: [field, extras] }) });
    await vi.waitFor(() => expect(controller.read().local.size).toBe(0));
    expect(controller.read().notice).toMatch(/Another edit arrived first/);
    expect(edit).toHaveBeenCalledOnce();
  });

  it("keeps a queued undo when only another field advances", async () => {
    const { controller, edit, complete, respond } = editor();
    controller.change(title, { text: "A" });
    controller.change(title, title.value);
    const other = { ...extras, revision: 1, value: { choices: ["Costs"] } };
    controller.receive(open({ revision: 1, fields: [title, other] }));
    await controller.submit(controller.read(), questions, "send");
    expect(respond).not.toHaveBeenCalled();
    complete[0]!({
      saved: true,
      current: open({
        revision: 2,
        fields: [{ ...title, revision: 1, value: { text: "A" } }, other],
      }),
    });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
    expect(edit).toHaveBeenLastCalledWith(
      expect.objectContaining({ field: { ...title, revision: 1 } }),
    );
  });

  it.each(["before pause", "after reconnect", "after first snapshot"])(
    "preserves queued typing when its first write echoes %s without a receipt",
    async (timing) => {
      const { controller, edit, complete, respond } = editor();
      controller.change(title, { text: "A" });
      controller.change(title, { text: "ABC" });
      const first = { ...title, revision: 1, value: { text: "A" } };
      const echoed = open({ revision: 1, fields: [first, extras] });
      if (timing === "before pause") controller.receive(echoed);
      controller.pause("offline");
      controller.pause("connecting");
      if (timing === "after first snapshot") controller.receive(open());
      controller.receive(echoed);
      complete[0]!({ saved: true, current: echoed });
      await controller.submit(controller.read(), questions, "send");
      expect(respond).not.toHaveBeenCalled();
      expect(edit).toHaveBeenCalledOnce();
      expect(controller.read().notice).toBeNull();
      expect(controller.read().local.get("title")).toEqual({
        value: { text: "ABC" },
        writing: null,
        baseRevision: 1,
      });
      controller.retry(controller.read(), first);
      expect(edit).toHaveBeenLastCalledWith({
        ...key,
        accessId: "allowed",
        field: { ...first, value: { text: "ABC" } },
      });
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it.each(["wait", "retry", "type"] as const)(
    "keeps a queued undo when a receipt goes missing and the first write echoes after %s",
    async (action) => {
      const { controller, edit, respond } = editor();
      edit.mockRejectedValueOnce(new Error("Lost receipt"));
      controller.change(title, { text: "A" });
      controller.change(title, title.value);
      await vi.waitFor(() => expect(controller.read().local.get("title")?.writing).toBeNull());
      if (action === "retry") controller.retry(controller.read(), title);
      if (action === "type") controller.change(title, { text: "First again" });
      const echo = { ...title, revision: 1, value: { text: "A" } };
      controller.receive(open({ revision: 1, fields: [echo, extras] }));
      expect(controller.read().local.get("title")).toEqual({
        value: action === "type" ? { text: "First again" } : title.value,
        writing: null,
        baseRevision: 1,
      });
      expect(edit).toHaveBeenCalledTimes(action === "wait" ? 1 : 2);
      await controller.submit(controller.read(), questions, "send");
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it("preserves a second toggle while a combined selection is in flight", async () => {
    const { controller, edit, complete, respond } = editor();
    controller.change(extras, { choices: ["Photos", "Costs"] });
    controller.change(extras, { choices: ["Photos"] });
    // The other screen removed Photos at the same time this screen added Costs.
    const field = { ...extras, revision: 2, value: { choices: ["Costs"] } };
    controller.receive(
      open({ revision: 1, fields: [title, { ...extras, revision: 1, value: { choices: [] } }] }),
    );
    const merged = open({ revision: 2, fields: [title, field] });
    controller.receive(merged);
    complete[0]!({ saved: true, current: merged });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
    expect(edit).toHaveBeenLastCalledWith({
      ...key,
      accessId: "allowed",
      field: { ...field, value: { choices: [] } },
    });
    expect(respond).not.toHaveBeenCalled();
  });

  it.each(["First", "AB"])(
    "continues with %s before the pre-disconnect edit arrives",
    async (text) => {
      const { controller, edit, complete, respond } = editor();
      controller.change(title, { text: "A" });
      controller.pause("offline");
      controller.receive(open());
      controller.change(title, { text });
      const first = open({
        revision: 1,
        fields: [{ ...title, revision: 1, value: { text: "A" } }, extras],
      });
      controller.receive(first);
      complete[0]!({ saved: true, current: first });
      await Promise.resolve();
      expect(edit).toHaveBeenCalledTimes(2);
      expect(controller.read().local.get("title")).toMatchObject({
        value: { text },
        baseRevision: 1,
        writing: null,
      });
      await controller.submit(controller.read(), questions, "send");
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it.each(["stream", "receipt"])(
    "saves typing during a retry of the same value when the %s arrives first",
    async (first) => {
      const { controller, edit, complete, respond } = editor();
      edit.mockRejectedValueOnce(new Error("Timeout"));
      const a = { ...title, revision: 1, value: { text: "A" } };
      controller.change(title, a.value);
      await vi.waitFor(() => expect(controller.read().local.get("title")?.writing).toBeNull());
      controller.retry(controller.read(), title);
      const next = { ...a, value: { text: "AB" } };
      controller.change(title, next.value);
      const echo = open({ revision: 1, fields: [a, extras] });
      if (first === "stream") controller.receive(echo);
      expect(edit).toHaveBeenCalledTimes(2);
      complete[0]!({ saved: true, current: echo });
      await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(3));
      if (first === "receipt") controller.receive(echo);
      expect(edit).toHaveBeenLastCalledWith({ ...key, accessId: "allowed", field: next });
      const updated = open({ revision: 2, fields: [{ ...next, revision: 2 }, extras] });
      complete[1]!({ saved: true, current: updated });
      await vi.waitFor(() => expect(controller.read().local.size).toBe(0));
      expect(controller.read().remote).toEqual(updated);
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it("retains a queued uncheck when the first edit arrives during a retry", async () => {
    const { controller, edit, complete } = editor();
    edit.mockRejectedValueOnce(new Error("Timeout"));
    const first = { ...extras, revision: 1, value: { choices: ["Photos", "Costs"] } };
    controller.change(extras, first.value);
    controller.change(extras, extras.value);
    await vi.waitFor(() => expect(controller.read().local.get("extras")?.writing).toBeNull());
    controller.retry(controller.read(), extras);
    const echo = open({ revision: 1, fields: [title, first] });
    controller.receive(echo);
    complete[0]!({ saved: true, current: echo });
    await Promise.resolve();
    expect(controller.read().local.get("extras")).toMatchObject({
      value: extras.value,
      baseRevision: 1,
      writing: null,
    });
  });

  it("lets the host combine queued checks when a merged update beats the receipt", async () => {
    const { controller, edit, complete, respond } = editor();
    const a = { ...extras, revision: 1, value: { choices: ["Photos", "Costs"] } };
    const b = { ...extras, revision: 2, value: { choices: ["Costs"] } };
    controller.change(extras, a.value);
    controller.change(extras, extras.value);
    controller.receive(open({ revision: 2, fields: [title, b] }));
    complete[0]!({ saved: true, current: open({ revision: 1, fields: [title, a] }) });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(2));
    expect(edit).toHaveBeenLastCalledWith({
      ...key,
      accessId: "allowed",
      field: { ...a, value: extras.value },
    });
    const merged = open({
      revision: 3,
      fields: [title, { ...b, revision: 3, value: { choices: [] } }],
    });
    complete[1]!({ saved: true, current: merged });
    await vi.waitFor(() => expect(controller.read().local.size).toBe(0));
    expect(controller.read().remote).toEqual(merged);
    expect(edit).toHaveBeenCalledTimes(2);
    expect(respond).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed edit only while its original field is unchanged", async () => {
    const { controller, edit, complete, respond } = editor();
    controller.change(title, { text: "Local only" });
    controller.pause("offline");
    await controller.submit(controller.read(), questions, "send");
    controller.receive(open());
    complete[0]!({ saved: true, current: open({ revision: 4 }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.read().remote).toEqual(open());
    expect(controller.read().local.get("title")).toEqual({
      value: { text: "Local only" },
      baseRevision: 0,
      writing: null,
    });
    expect(edit).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
    const previous = controller.read();
    controller.receive(open({ accessId: "new-grant" }));
    controller.change(title, { text: "From the old grant" }, previous);
    expect(edit).toHaveBeenCalledOnce();
    expect(controller.read().local.size).toBe(0);
  });

  it.each(["closed", "unavailable"] as const)(
    "forgets local work when %s and ignores late receipts",
    async (state) => {
      const { controller, complete, respond } = editor();
      controller.change(title, { text: "Local" });
      controller.receive({ state });
      complete[0]!({ saved: true, current: open({ revision: 3 }) });
      await Promise.resolve();
      await controller.submit(controller.read(), questions, "dismiss");
      expect(controller.read().remote).toEqual({ state });
      expect(controller.read().local.size).toBe(0);
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it("requires a fresh Send on updated answers without restoring the prior value", async () => {
    const { controller, respond } = editor();
    const pressed = controller.read();
    const updated = open({
      revision: 1,
      fields: [{ ...title, revision: 1, value: { text: "Other" } }, extras],
    });
    controller.receive(updated);
    await controller.submit(pressed, questions, "send");
    expect(respond).not.toHaveBeenCalled();
    expect(controller.read().local.size).toBe(0);
    expect(controller.read().notice).toMatch(/draft changed/);
    expect(controller.read().remote).toEqual(updated);
    await controller.submit(controller.read(), questions, "send");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        answers: { title: "Other", extras: "Photos" },
      }),
    );
  });

  it("retries an uncertain submission only on click with its original id, then resets on refusal", async () => {
    const { controller, respond } = editor();
    respond.mockRejectedValueOnce(new Error("Offline"));
    await controller.submit(controller.read(), questions, "send");
    controller.pause("offline");
    controller.receive(open());
    expect(respond).toHaveBeenCalledOnce();
    respond.mockRejectedValueOnce({ _tag: "OrchestrationDispatchCommandError" });
    await controller.submit(controller.read(), questions, "send");
    expect(respond.mock.calls[1]).toEqual(respond.mock.calls[0]);
    await controller.submit(controller.read(), questions, "send");
    expect(respond.mock.calls[2]![0].commandId).not.toEqual(respond.mock.calls[0]![0].commandId);
    controller.receive(open({ sending: true }));
    await controller.submit(controller.read(), questions, "dismiss");
    expect(respond).toHaveBeenCalledTimes(3);
    controller.receive(open({ revision: 1 }));
    expect(controller.read().attempt).toBeNull();
    await controller.submit(controller.read(), questions, "send");
    expect(respond.mock.calls[3]![0].commandId).not.toEqual(respond.mock.calls[2]![0].commandId);
  });

  it("blocks Send even with a complete draft when a move is queued at the same revision", async () => {
    const { controller, respond } = editor();
    controller.receive(open({ moveQueued: true }));
    await controller.submit(controller.read(), questions, "send");
    expect(respond).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed local edit through a queued move and its cancellation", () => {
    const { controller, edit, respond } = editor();
    controller.change(title, { text: "Local only" });
    controller.pause("offline");
    controller.receive(open({ moveQueued: true }));
    expect(controller.read().local.get("title")?.value).toEqual({ text: "Local only" });
    controller.receive(open());
    expect(controller.read().remote).toEqual(open());
    expect(controller.read().local.get("title")?.value).toEqual({ text: "Local only" });
    expect(edit).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
  });

  it("allows only explicit dismissal for superseded pages and drops every answer", async () => {
    const { controller, respond, edit } = editor();
    controller.receive(open({ superseded: true }));
    controller.change(title, { text: "Blocked" });
    await controller.submit(controller.read(), questions, "send");
    expect(edit).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    await controller.submit(controller.read(), questions, "dismiss");
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...key,
        answers: {},
        unanswered: { title: "dismissed", extras: "dismissed" },
        inputVersion: { accessId: "allowed", revision: 0 },
      }),
    );
  });
});

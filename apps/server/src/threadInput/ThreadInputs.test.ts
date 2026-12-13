import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AgentPageId,
  AgentPageVersionId,
  ApprovalRequestId,
  AuthSessionId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  type OrchestrationCommand,
  ProjectId,
  ProviderInstanceId,
  RELAY_DEVICE_SESSION_SUBJECT,
  ThreadId,
  ThreadMoveRequestId,
  type ThreadInputDraft,
  type ThreadInputSnapshot,
  TurnId,
} from "@threadlines/contracts";
import { extractPendingRequestId } from "@threadlines/shared/pendingRequests";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { makeChoiceToolHandler } from "../mcp/choiceToolHandlers.ts";
import { roomToolsFor } from "../mcp/roomToolAccess.ts";
import { OrchestrationLayerLive } from "../orchestration/runtimeLayer.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { questionAnswerMessageId } from "../orchestration/userInput.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { ThreadInputs, ThreadInputsLive } from "./ThreadInputs.ts";

const createdAt = "2026-01-01T00:00:00.000Z";
const owner = AuthSessionId.make("desktop");
const phone = AuthSessionId.make("phone");
const threadId = ThreadId.make("chat");
const turnId = TurnId.make("first-turn");
const projectId = ProjectId.make("project");
const pageId = AgentPageId.make("11111111-1111-4111-8111-111111111111");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
const queueMove = {
  type: "thread.move.queue",
  threadId,
  commandId: CommandId.make("queue-move"),
  requestId: ThreadMoveRequestId.make("move"),
  target: { environmentId: EnvironmentId.make("other"), label: "Other computer" },
  mode: "when-done",
  requestedBy: { kind: "user" },
  createdAt,
} satisfies OrchestrationCommand;

function draft(snapshot: ThreadInputSnapshot) {
  if (snapshot.state !== "open") throw new Error(`No draft: ${snapshot.state}`);
  return snapshot.draft;
}

/** Real Choice handler, event log, projections, command queue and SQLite. No provider process. */
function startRuntime(path?: string) {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(OrchestrationLayerLive, ThreadInputsLive).pipe(
      Layer.provide(RepositoryIdentityResolverLive),
      Layer.provideMerge(
        path
          ? makeSqlitePersistenceLive(path, { backgroundWalCheckpoint: false })
          : SqlitePersistenceMemory,
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "live-answers-" })),
      Layer.provide(NodeServices.layer),
    ),
  );
  onTestFinished(() => runtime.dispose());
  return runtime;
}

async function fixture(withPage = false, path?: string, units: "one" | "many" = "one") {
  const runtime = startRuntime(path);
  const run = <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect);
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const forms = await runtime.runPromise(Effect.service(ThreadInputs));
  const query = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  const view = query
    .getThreadDetailById(threadId)
    .pipe(Effect.map(Option.getOrUndefined), Effect.orDie);
  const dispatch = (command: OrchestrationCommand) => run(engine.dispatch(command));
  for (const [id, role, subject, method, device] of [
    [owner, "owner", "desktop-bootstrap", "browser-session-cookie", "desktop"],
    [phone, "client", RELAY_DEVICE_SESSION_SUBJECT, "bearer-session-token", "mobile"],
    ["peer", "peer", RELAY_DEVICE_SESSION_SUBJECT, "bearer-session-token", "desktop"],
    ["bridge", "owner", "desktop-bootstrap", "bearer-session-token", "desktop"],
    ["cli", "client", RELAY_DEVICE_SESSION_SUBJECT, "bearer-session-token", "bot"],
    ["controller", "owner", "desktop-bootstrap", "browser-session-cookie", "bot"],
    ["bot", "client", "one-time-token", "browser-session-cookie", "bot"],
    ["paired", "client", "one-time-token", "bearer-session-token", "desktop"],
    ["laptop", "owner", "owner-bootstrap", "bearer-session-token", "desktop"],
    ["browser", "client", "one-time-token", "browser-session-cookie", "mobile"],
    ["web-owner", "owner", "owner-bootstrap", "browser-session-cookie", "desktop"],
  ] as const) {
    await run(sql`INSERT INTO auth_sessions
      (session_id,role,subject,method,client_device_type,issued_at,expires_at)
      VALUES (${id},${role},${subject},${method},${device},${createdAt},'2099-01-01T00:00:00.000Z')`);
  }
  await run(sql`INSERT INTO relay_devices
    (device_id,request_id,relay_origin,session_id,state,label,kind,device_public_key,created_at,updated_at)
    VALUES ('d','r','https://relay.invalid',${phone},'active','Phone','phone','test',${createdAt},${createdAt})`);
  await dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId,
    title: "Project",
    workspaceRoot: "/tmp/answers",
    defaultModelSelection: modelSelection,
    createdAt,
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread"),
    threadId,
    projectId,
    title: "Test",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    createdAt,
  });
  await dispatch({
    type: "thread.session.set",
    commandId: CommandId.make("session"),
    threadId,
    createdAt,
    session: {
      threadId,
      status: "running",
      providerName: "codex",
      providerInstanceId: modelSelection.instanceId,
      runtimeMode: "approval-required",
      activeTurnId: turnId,
      lastError: null,
      updatedAt: createdAt,
    },
  });
  const publish = (version: number) =>
    dispatch({
      type: "thread.page.publish",
      commandId: CommandId.make(`page-${version}`),
      threadId,
      createdAt,
      page: {
        pageId,
        versionId: AgentPageVersionId.make(`22222222-2222-4222-8222-22222222222${version}`),
        version,
        turnId,
        participantId: null,
        title: "Worksheet",
        kind: "html",
        height: 360,
      },
    });
  if (withPage) await publish(1);
  const ask = makeChoiceToolHandler({
    supportsLiveInput: true,
    engine,
    readThread: () => view,
    readTurnActivities: () => Effect.succeed([]),
    isLive: () => Effect.succeed(true),
  });
  const asked = await run(
    ask(
      {
        threadId,
        sessionKey: threadId,
        participantId: null,
        generation: 1,
        agentId: "test",
        browser: false,
        pages: true,
        commands: false,
        device: false,
        computer: false,
        roomTools: new Set(roomToolsFor(undefined, { guideOnly: true })),
      },
      {
        live: true,
        ...(withPage ? { pageId } : {}),
        groups: [
          { header: "Value", question: "What is the reading?", mode: "text" },
          {
            header: "Units",
            question: "How is it measured?",
            mode: units,
            reason: "Use the meter.",
            options: [{ label: "Metric", recommended: true }, { label: "Imperial" }],
          },
        ],
      },
    ),
  );
  expect(asked.outcome, asked.detail).toBe("asked_user");
  const payload = (await run(view))?.activities.find(
    (a) => a.kind === "user-input.requested",
  )?.payload;
  const requestId = ApprovalRequestId.make(extractPendingRequestId(payload) ?? "missing");
  const key = { threadId, requestId };
  const observe = (client: AuthSessionId) => forms.subscribe(client, key, engine);
  const read = async (client = owner) =>
    Option.getOrThrow(await run(Stream.runHead(observe(client))));
  const select = (allowed: boolean, target = phone, admin = owner) =>
    run(forms.setDevice(admin, { sessionId: target, allowed }));
  const change = (id: AuthSessionId, seen: ThreadInputDraft, index: number, text: string) =>
    run(
      forms.edit(id, {
        ...key,
        accessId: seen.accessId,
        field: {
          ...seen.fields[index]!,
          value: index === 0 ? { text } : { choices: [text] },
        },
      }),
    );
  function response(client: AuthSessionId, seen: ThreadInputDraft, id: string, text = "33") {
    return {
      type: "thread.user-input.respond",
      ...key,
      commandId: CommandId.make(id),
      inputSessionId: client,
      inputVersion: { revision: seen.revision, accessId: seen.accessId },
      createdAt,
      answers: { "choice-1": text, "choice-2": "Imperial" },
    } satisfies OrchestrationCommand;
  }
  return {
    run,
    sql,
    runtime,
    engine,
    forms,
    key,
    observe,
    read,
    select,
    change,
    response,
    dispatch,
    publish,
  };
}

describe("live Choice answers", () => {
  it("requires an explicit device grant and invalidates the old grant on revoke and re-pair", async () => {
    const { run, sql, forms, select, read, change } = await fixture();
    expect(await read(phone)).toEqual({ state: "unavailable" });
    for (const id of ["bridge", "cli", "peer", "controller", "bot"]) {
      await expect(select(true, AuthSessionId.make(id))).rejects.toThrow();
      await expect(select(true, phone, AuthSessionId.make(id))).rejects.toThrow();
      expect(await read(AuthSessionId.make(id))).toEqual({ state: "unavailable" });
    }
    await expect(select(true, phone, phone)).rejects.toThrow();
    await select(true);
    const first = draft(await read(phone));
    await select(true);
    expect(draft(await read(phone)).accessId).toBe(first.accessId);
    expect(Option.getOrThrow(await run(Stream.runHead(forms.devices(owner))))).toEqual([phone]);
    await select(false);
    expect(await read(phone)).toEqual({ state: "unavailable" });
    await select(true);
    expect(draft(await read(phone)).accessId).not.toBe(first.accessId);
    expect((await change(phone, first, 0, "stale")).saved).toBe(false);
    await run(sql`UPDATE auth_sessions SET revoked_at = ${createdAt} WHERE session_id = ${phone}`);
    expect(await read(phone)).toEqual({ state: "unavailable" });
    await expect(select(true)).rejects.toThrow();
  });

  it("lets the desktop select paired cookie and bearer sessions without granting management", async () => {
    const { read, select } = await fixture();
    for (const id of ["paired", "laptop", "browser", "web-owner"]) {
      const client = AuthSessionId.make(id);
      expect(await read(client)).toEqual({ state: "unavailable" });
      await select(true, client);
      expect((await read(client)).state).toBe("open");
      await expect(select(true, phone, client)).rejects.toThrow();
    }
  });

  it("requires a matching active relay client even after an earlier grant", async () => {
    const { run, sql, forms, select, read, change } = await fixture();
    await select(true);
    const seen = draft(await read(phone));
    for (const update of [
      sql`UPDATE auth_sessions SET client_device_type = 'bot' WHERE session_id = ${phone}`,
      sql`UPDATE auth_sessions SET client_device_type = 'mobile', method = 'browser-session-cookie'
        WHERE session_id = ${phone}`,
      sql`UPDATE auth_sessions SET method = 'bearer-session-token', role = 'owner' WHERE session_id = ${phone}`,
    ]) {
      await run(update);
      expect(await read(phone)).toEqual({ state: "unavailable" });
      await expect(select(true)).rejects.toThrow();
    }
    await run(sql`UPDATE auth_sessions SET role = 'client' WHERE session_id = ${phone}`);
    for (const update of [
      sql`UPDATE relay_devices SET state = 'revoking'`,
      sql`UPDATE relay_devices SET state = 'active', access_grant = 'peer'`,
      sql`UPDATE relay_devices SET access_grant = 'client', session_id = 'other'`,
    ]) {
      await run(update);
      expect(await read(phone)).toEqual({ state: "unavailable" });
      await expect(select(true)).rejects.toThrow();
      expect((await change(phone, seen, 0, "denied")).current).toEqual({ state: "unavailable" });
      expect(Option.getOrThrow(await run(Stream.runHead(forms.devices(owner))))).toEqual([]);
    }
  });

  it("keeps a silently renewed reader open and clears idle answers at the new expiry", async () => {
    const { run, sql, select, observe, forms } = await fixture();
    await select(true);
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(createdAt));
        const expires = (ms: number) =>
          sql`UPDATE auth_sessions SET expires_at = ${new Date(Date.parse(createdAt) + ms).toISOString()}
              WHERE session_id = ${phone}`;
        yield* expires(1000);
        const first = yield* Deferred.make<void>();
        const snapshots: Array<readonly [ThreadInputSnapshot, readonly AuthSessionId[]]> = [];
        yield* observe(phone).pipe(
          Stream.zipLatest(forms.devices(owner)),
          Stream.runForEach((snapshot) => {
            snapshots.push(snapshot);
            return Deferred.succeed(first, undefined);
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(first);
        expect(snapshots[0]?.[0].state).toBe("open");
        expect(snapshots[0]?.[1]).toEqual([phone]);
        yield* TestClock.adjust(500);
        yield* expires(2000);
        yield* TestClock.adjust(1499);
        expect(snapshots.at(-1)).toEqual(snapshots[0]);
        yield* TestClock.adjust(1);
        expect(snapshots.at(-1)).toEqual([{ state: "unavailable" }, []]);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
  });

  it("streams the first accepted value to both screens, preserves independent edits and lets the user re-edit", async () => {
    const { engine, select, run, observe, read, change } = await fixture();
    await select(true);
    const [desktop, mobile] = await Promise.all([read().then(draft), read(phone).then(draft)]);
    const before = await run(Stream.runCollect(engine.readEvents(0)));
    const update = run(
      observe(phone).pipe(
        Stream.filter((v) => v.state === "open" && v.draft.revision === 1),
        Stream.runHead,
      ),
    );
    const [left, right] = await Promise.all([
      change(owner, desktop, 0, "22"),
      change(phone, mobile, 0, "33"),
    ]);
    expect([left.saved, right.saved].sort()).toEqual([false, true]);
    const first = left.saved ? "22" : "33";
    expect(draft(Option.getOrThrow(await update)).fields[0]?.value).toEqual({ text: first });
    expect(draft((left.saved ? right : left).current).fields[0]?.value).toEqual({ text: first });
    await expect(change(phone, mobile, 1, "unlisted")).rejects.toThrow();
    expect((await change(phone, mobile, 1, "Imperial")).saved).toBe(true);
    expect((await change(owner, draft(await read()), 0, "private draft")).saved).toBe(true);
    const next = draft(await read(phone));
    expect(next.revision).toBe(3);
    expect(next.fields.map((f) => f.value)).toEqual([
      { text: "private draft" },
      { choices: ["Imperial"] },
    ]);
    expect(await run(Stream.runCollect(engine.readEvents(0)))).toEqual(before);
  });

  it("combines simultaneous checks and removals without resurrecting earlier selections", async () => {
    const { select, read, change, forms, run, key } = await fixture(false, undefined, "many");
    await select(true);
    const desktop = draft(await read());
    const mobile = draft(await read(phone));
    await change(owner, desktop, 1, "Metric (Recommended)");
    // An unrelated field does not affect how far the selection has advanced.
    await change(phone, mobile, 0, "42");
    expect((await change(phone, mobile, 1, "Imperial")).saved).toBe(true);
    const both = draft(await read(phone));
    expect(both.fields[1]?.value).toEqual({ choices: ["Metric (Recommended)", "Imperial"] });
    expect(both.fields[1]).not.toHaveProperty("previousChoices");
    expect(draft(await read()).fields).toEqual(both.fields);
    // From that same pair of checks the devices each uncheck a different box.
    await change(owner, draft(await read()), 1, "Metric (Recommended)");
    expect((await change(phone, both, 1, "Imperial")).saved).toBe(true);
    const none = draft(await read());
    expect(none.fields[1]?.value).toEqual({ choices: [] });
    expect((await change(phone, mobile, 1, "Imperial")).saved).toBe(false);
    await run(
      forms.edit(owner, {
        ...key,
        accessId: none.accessId,
        field: { ...none.fields[1]!, value: { text: "A different unit" } },
      }),
    );
    expect((await change(owner, none, 1, "Metric (Recommended)")).saved).toBe(false);
    expect(draft(await read(phone)).fields[1]?.value).toEqual({ text: "A different unit" });
  });

  it("treats the same concurrent edit as saved once, but never rebases across later changes", async () => {
    const { select, read, change } = await fixture();
    await select(true);
    const desktop = draft(await read());
    const mobile = draft(await read(phone));
    await change(owner, desktop, 0, "A");
    expect((await change(phone, mobile, 0, "A")).saved).toBe(true);
    expect(draft(await read(phone)).revision).toBe(1);
    await change(owner, draft(await read()), 0, "B");
    await change(owner, draft(await read()), 0, "A");
    expect((await change(phone, mobile, 0, "A")).saved).toBe(false);
    expect((await change(phone, mobile, 1, "Metric (Recommended)")).saved).toBe(true);
    expect((await change(owner, desktop, 1, "Imperial")).saved).toBe(false);
  });

  it("atomically accepts only the draft seen and one answer, deduplicates lost receipts and closes both views", async () => {
    const { select, run, engine, read, response, change, dispatch, key, sql } = await fixture();
    await select(true);
    await change(owner, draft(await read()), 0, "22");
    await change(owner, draft(await read()), 1, "Imperial");
    const previous = draft(await read());
    await change(phone, draft(await read(phone)), 0, "33");
    const [a, b] = await Promise.all([read().then(draft), read(phone).then(draft)]);
    await expect(dispatch(response(owner, previous, "stale", "22"))).rejects.toThrow(/changed/);
    await expect(dispatch(response(owner, a, "forged", "99"))).rejects.toThrow(/changed/);
    await expect(dispatch(response(phone, a, "wrong-sign-in"))).rejects.toThrow(/changed/);
    const { inputVersion: _, ...legacy } = response(owner, a, "legacy");
    await expect(dispatch(legacy)).rejects.toThrow(/selected device/);
    const commands = [response(owner, a, "desktop-send"), response(phone, b, "phone-send")];
    const results = await Promise.allSettled(commands.map(dispatch));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const index = results.findIndex((result) => result.status === "fulfilled");
    expect(await dispatch(commands[index]!)).toEqual(
      (results[index] as PromiseFulfilledResult<unknown>).value,
    );
    expect(draft(await read()).sending).toBe(true);
    expect((await change(phone, b, 0, "too late")).saved).toBe(false);
    expect(
      (await run(Stream.runCollect(engine.readEvents(0)))).filter(
        (event) => event.type === "thread.user-input-response-requested",
      ),
    ).toHaveLength(1);
    await dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("resolve"),
      threadId,
      createdAt,
      activity: {
        id: EventId.make("answer"),
        kind: "user-input.resolved",
        tone: "info",
        summary: "Sent",
        turnId,
        createdAt,
        payload: { requestId: key.requestId },
      },
    });
    expect(await read()).toEqual({ state: "closed" });
    expect(await read(phone)).toEqual({ state: "closed" });
    expect(await run(sql`SELECT * FROM thread_input_drafts`)).toHaveLength(0);
    await expect(dispatch(response(owner, a, "late"))).rejects.toThrow(/closed/);
  });

  it("refreshes open streams on grant changes, including a stream opened after a field write", async () => {
    const { select, run, observe, read, change, forms } = await fixture();
    await select(true);
    await change(owner, draft(await read()), 0, "unsent");
    const devices = run(Stream.runHead(forms.devices(owner)));
    expect(Option.getOrThrow(await devices)).toEqual([phone]);
    const lost = run(
      observe(phone).pipe(
        Stream.filter((s) => s.state === "unavailable"),
        Stream.runHead,
      ),
    );
    await select(false);
    expect(Option.getOrThrow(await lost)).toEqual({ state: "unavailable" });
    const access = run(
      observe(phone).pipe(
        Stream.filter((s) => s.state === "open"),
        Stream.runHead,
      ),
    );
    await select(true);
    expect(draft(Option.getOrThrow(await access)).fields[0]?.value).toEqual({ text: "unsent" });
  });

  it("never accepts an unseen edit together with an older submission", async () => {
    const { dispatch, response, change, select, read } = await fixture();
    await select(true);
    await change(owner, draft(await read()), 0, "33");
    await change(owner, draft(await read()), 1, "Imperial");
    const desktop = draft(await read());
    const mobile = draft(await read(phone));
    const [edit, submit] = await Promise.allSettled([
      change(phone, mobile, 0, "44"),
      dispatch(response(owner, desktop, "race-send")),
    ]);
    expect(edit.status).toBe("fulfilled");
    const current = draft(await read());
    if (edit.status === "fulfilled" && edit.value.saved) {
      expect(submit.status).toBe("rejected");
      expect(current.fields[0]?.value).toEqual({ text: "44" });
      expect(current.sending).toBe(false);
    } else {
      expect(submit.status).toBe("fulfilled");
      expect(current.fields[0]?.value).toEqual({ text: "33" });
      expect(current.sending).toBe(true);
    }
  });

  it("only releases the failed claim and rejects retries with a stale version", async () => {
    const { dispatch, response, change, read, key } = await fixture();
    await change(owner, draft(await read()), 0, "33");
    await change(owner, draft(await read()), 1, "Imperial");
    const seen = draft(await read());
    const report = (failed: string, id: string) =>
      dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId,
        createdAt,
        activity: {
          id: EventId.make(id),
          kind: "provider.user-input.respond.failed",
          tone: "error",
          summary: "Could not send answer",
          turnId,
          createdAt,
          payload: { requestId: key.requestId, commandId: failed, detail: "The provider is busy." },
        },
      });
    await dispatch(response(owner, seen, "first-send"));
    await report("unrelated", "other-failure");
    expect(draft(await read()).sending).toBe(true);
    await report("first-send", "send-failed");
    const retry = draft(await read());
    expect(retry.sending).toBe(false);
    expect(retry.fields).toEqual(seen.fields);
    expect(retry.revision).toBeGreaterThan(seen.revision);
    await expect(dispatch(response(owner, seen, "stale-retry"))).rejects.toThrow(/changed/);
    await dispatch(response(owner, retry, "deliberate-retry"));
    await report("first-send", "late-failure");
    expect(draft(await read()).sending).toBe(true);
  });

  it.each(["unknown", "archived", "queued", "delivered", "dismissed", "draft"] as const)(
    "reconciles a %s answer after restart without sending anything",
    async (outcome) => {
      const folder = mkdtempSync(join(tmpdir(), "live-input-"));
      onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
      const path = join(folder, "test.sqlite");
      const host = await fixture(true, path);
      await host.select(true);
      await host.change(owner, draft(await host.read()), 0, "33");
      await host.change(owner, draft(await host.read()), 1, "Imperial");
      const before = draft(await host.read());
      const command = host.response(owner, before, "accepted");
      if (outcome === "dismissed") {
        await host.dispatch({
          ...command,
          answers: {},
          unanswered: { "choice-1": "dismissed", "choice-2": "dismissed" },
        });
      } else if (outcome !== "draft") {
        await host.dispatch(command);
      }
      if (outcome === "queued" || outcome === "delivered") {
        await host.dispatch({
          ...(outcome === "queued"
            ? { type: "thread.follow-up.submit" as const, delivery: "queue" as const }
            : { type: "thread.follow-up.accept" as const }),
          commandId: CommandId.make(outcome),
          threadId,
          turnId,
          message: {
            messageId: questionAnswerMessageId(host.key.requestId),
            role: "user",
            text: "33, Imperial",
            attachments: [],
          },
          participantId: null,
          createdAt,
        });
      }
      if (outcome === "archived") {
        await host.dispatch({
          type: "thread.archive",
          threadId,
          commandId: CommandId.make("archive"),
        });
      }
      await host.runtime.dispose();
      // Rebuild the projections and startup command model from the same on-disk host.
      const boot = startRuntime(path);
      const engine = await boot.runPromise(Effect.service(OrchestrationEngineService));
      const forms = await boot.runPromise(Effect.service(ThreadInputs));
      if (outcome === "archived") {
        await boot.runPromise(
          engine.dispatch({
            type: "thread.unarchive",
            threadId,
            commandId: CommandId.make("restore"),
          }),
        );
      }
      const recovered = Option.getOrThrow(
        await boot.runPromise(Stream.runHead(forms.subscribe(owner, host.key, engine))),
      );
      const events = await boot.runPromise(Stream.runCollect(engine.readEvents(0)));
      const responses = events.filter(
        (event) => event.type === "thread.user-input-response-requested",
      );
      expect(responses).toHaveLength(outcome === "draft" ? 0 : 1);
      if (outcome === "draft") {
        expect(draft(recovered)).toEqual(before);
      } else if (outcome === "unknown" || outcome === "archived") {
        const next = draft(recovered);
        expect(next).toMatchObject({ sending: false, interrupted: true, fields: before.fields });
        expect(next.revision).toBeGreaterThan(before.revision);
        await expect(
          boot.runPromise(engine.dispatch(host.response(owner, before, "stale-send"))),
        ).rejects.toThrow(/changed/);
        await boot.runPromise(engine.dispatch(host.response(owner, next, "resend-current")));
      } else {
        expect(recovered.state).toBe("closed");
        expect(
          events.filter(
            (event) =>
              event.type === "thread.activity-appended" &&
              event.payload.activity.kind === "user-input.resolved",
          ),
        ).toHaveLength(1);
      }
    },
  );

  it("rejects a legacy answer to a closed Choice after restart but allows an unknown provider callback", async () => {
    const folder = mkdtempSync(join(tmpdir(), "live-input-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const path = join(folder, "test.sqlite");
    const host = await fixture(false, path);
    await host.change(owner, draft(await host.read()), 0, "33");
    await host.change(owner, draft(await host.read()), 1, "Imperial");
    const answer = host.response(owner, draft(await host.read()), "accepted");
    await host.dispatch(answer);
    await host.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("resolve"),
      threadId,
      createdAt,
      activity: {
        id: EventId.make("answer"),
        kind: "user-input.resolved",
        tone: "info",
        summary: "Sent",
        turnId,
        createdAt,
        payload: { requestId: host.key.requestId },
      },
    });
    await host.runtime.dispose();

    const boot = startRuntime(path);
    const engine = await boot.runPromise(Effect.service(OrchestrationEngineService));
    const legacy = {
      type: "thread.user-input.respond",
      ...host.key,
      commandId: CommandId.make("late-legacy"),
      answers: answer.answers,
      createdAt,
    } satisfies OrchestrationCommand;
    await expect(boot.runPromise(engine.dispatch(legacy))).rejects.toThrow(/closed/);
    const providerId = ApprovalRequestId.make("provider-only");
    await boot.runPromise(
      engine.dispatch({ ...legacy, commandId: CommandId.make("callback"), requestId: providerId }),
    );
    const events = await boot.runPromise(Stream.runCollect(engine.readEvents(0)));
    expect(
      events
        .filter((event) => event.type === "thread.user-input-response-requested")
        .map((event) => event.payload.requestId),
    ).toEqual([host.key.requestId, providerId]);
  });

  it("refuses a live answer composed before the move was queued but accepts explicit dismissal", async () => {
    const { read, change, dispatch, response, run, engine } = await fixture();
    await change(owner, draft(await read()), 0, "33");
    await change(owner, draft(await read()), 1, "Imperial");
    const original = draft(await read());
    await dispatch(queueMove);
    expect(draft(await read())).toEqual({ ...original, moveQueued: true });
    await expect(dispatch(response(owner, original, "send"))).rejects.toThrow(/changed/);
    await dispatch({
      ...response(owner, original, "dismiss"),
      answers: {},
      unanswered: { "choice-1": "dismissed", "choice-2": "dismissed" },
    });
    const events = await run(Stream.runCollect(engine.readEvents(0)));
    expect(
      events
        .filter((event) => event.type === "thread.user-input-response-requested")
        .map(({ payload: { answers, unanswered } }) => ({ answers, unanswered })),
    ).toEqual([{ answers: {}, unanswered: { "choice-1": "dismissed", "choice-2": "dismissed" } }]);
  });

  it("keeps edits made while a move waits and accepts Send after cancellation", async () => {
    const { read, change, dispatch, response } = await fixture();
    await change(owner, draft(await read()), 0, "33");
    const before = draft(await read());
    await dispatch(queueMove);
    const edit = await change(owner, before, 1, "Imperial");
    expect(edit.saved).toBe(true);
    expect(draft(edit.current).moveQueued).toBe(true);
    await dispatch({
      type: "thread.move.unqueue",
      threadId,
      commandId: CommandId.make("cancel-move"),
      requestId: queueMove.requestId,
      createdAt,
    });
    const restored = draft(await read());
    expect(restored.moveQueued).toBeUndefined();
    expect(restored.fields).toEqual(draft(edit.current).fields);
    await dispatch(response(owner, restored, "send"));
    expect(draft(await read()).sending).toBe(true);
  });

  it("binds to the exact published page and only permits explicit dismissal after replacement", async () => {
    const { read, publish, change, dispatch, response } = await fixture(true);
    await change(owner, draft(await read()), 0, "33");
    await change(owner, draft(await read()), 1, "Imperial");
    const original = draft(await read());
    await publish(2);
    expect(draft(await read()).superseded).toBe(true);
    expect((await change(owner, original, 0, "44")).saved).toBe(false);
    await expect(dispatch(response(owner, original, "obsolete"))).rejects.toThrow(/changed/);
    await dispatch({
      ...response(owner, original, "dismiss"),
      answers: {},
      unanswered: { "choice-1": "dismissed", "choice-2": "dismissed" },
    });
    expect(draft(await read()).sending).toBe(true);
  });
});

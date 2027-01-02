/**
 * Agents finding and reading chats (docs/design/reading-chats.md, "Tests that
 * must exist"), against the real orchestration engine, projections and
 * migrations. Linked computers are real ones too: each has its own database,
 * gate and peer route, and only the network between them is stood in for.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CHAT_READ_REQUEST_MAX_CHATS,
  type ChatReadAccess,
  type ChatReadAsker,
  ChatReadRequestId,
  CommandId,
  EnvironmentId,
  type PeerDescriptor,
  PeerRpcGroup,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import { chatHref } from "@threadlines/shared/chatReads";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { RpcTest } from "effect/rpc";
import { TestClock } from "effect/testing";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import {
  ComputerLinkClient,
  ComputerLinkUnavailableError,
  type PeerClient,
} from "../links/ComputerLinkClient.ts";
import { ComputerLinkRepository, type ComputerLinkRow } from "../links/ComputerLinkRepository.ts";
import { ComputerLinks } from "../links/ComputerLinks.ts";
import { LinkMoves } from "../links/LinkMoves.ts";
import { LinkRequests } from "../links/LinkRequests.ts";
import { makePeerRpcLayer } from "../links/peerRoute.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  RelayDeviceRepository,
  RelayDeviceRepositoryLive,
} from "../relay/RelayDeviceRepository.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ChatFinder, ChatFinderLive } from "./ChatFinder.ts";
import { ChatReadAnswers, ChatReadAnswersLive } from "./ChatReadAnswers.ts";
import { type ChatReader, ChatReadGate, ChatReadGateLive } from "./ChatReadGate.ts";

const AT = "2026-12-01T10:00:00.000Z";
const START = Date.parse("2026-12-29T09:00:00.000Z");
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
const HOME = ProjectId.make("project-home");
const OTHER = ProjectId.make("project-other");
const ASKING = ThreadId.make("chat-asking");
const DEVICE = "device-mac";

/** Real time: the suites run on the test clock, and some of the work is forked. */
const wallClockSleep = (durationMs: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, durationMs)));
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (yield* check) return;
      yield* wallClockSleep(20);
    }
    return yield* Effect.die(new Error(`Timed out waiting until ${what}.`));
  });

interface Peer {
  readonly label: string;
  readonly client: PeerClient;
  offline?: boolean;
  /** An older version, with no idea of reading chats. */
  old?: boolean;
  calls: number;
}

/** A linked computer's connection to `to`, answered by its real peer route. */
const connect = (to: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly gate: ChatReadGate["Service"];
  readonly devices: RelayDeviceRepository["Service"];
}) =>
  RpcTest.makeClient(PeerRpcGroup).pipe(
    Effect.provide(
      makePeerRpcLayer({ sessionId: AuthSessionId.make("session-mac"), deviceId: DEVICE }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ChatReadGate, to.gate),
            Layer.succeed(RelayDeviceRepository, to.devices),
            ServerEnvironment.layerTest({ environmentId: to.environmentId, label: to.label }),
            Layer.mock(LinkRequests)({}),
            Layer.mock(LinkMoves)({}),
            Layer.mock(ComputerLinks)({}),
            Layer.mock(RelayHost)({ admitDirect: () => null }),
            Layer.mock(ProviderRegistry)({}),
            Layer.mock(ServerSettingsService)({}),
            Layer.mock(ProjectionSnapshotQuery)({}),
            Layer.mock(RepositoryIdentityResolver)({}),
          ),
        ),
      ),
    ),
  );

const makeComputer = (options: {
  readonly id: string;
  readonly label: string;
  readonly access?: ChatReadAccess;
}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const environmentId = EnvironmentId.make(options.id);
    const peers = new Map<string, Peer>();
    const unavailable = (id: string) =>
      new ComputerLinkUnavailableError({ environmentId: id, detail: "offline", revoked: false });
    const orchestration = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    );
    const base = Layer.mergeAll(orchestration, RelayDeviceRepositoryLive).pipe(
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(RepositoryIdentityResolver)({ resolve: () => Effect.succeed(null) }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ComputerLinkRepository)({
            list: Effect.sync(() =>
              [...peers].map(
                ([id, peer]) =>
                  ({
                    linkId: `link-${id}`,
                    remoteEnvironmentId: id,
                    remoteLabel: peer.label,
                    state: "active",
                  }) as unknown as ComputerLinkRow,
              ),
            ),
          }),
          Layer.mock(ComputerLinkClient)({
            cachedDescribe: () => null,
            noteRemoteLabel: () => undefined,
            describe: (id) => {
              const peer = peers.get(id);
              return peer === undefined || peer.offline === true
                ? Effect.fail(unavailable(id))
                : Effect.succeed((peer.old === true ? {} : { chatReads: true }) as PeerDescriptor);
            },
            withPeer: (id, use) => {
              const peer = peers.get(id);
              if (peer === undefined || peer.offline === true) return Effect.fail(unavailable(id));
              peer.calls += 1;
              return use(peer.client).pipe(
                Effect.mapError((error) =>
                  error._tag === "PeerRpcError" ? error : unavailable(id),
                ),
              );
            },
          }),
          ServerEnvironment.layerTest({ environmentId, label: options.label }),
          ServerSettingsService.layerTest({ agentChatReading: options.access ?? "ask" }),
        ),
      ),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "chat-reads-test-" })),
    );
    const context = yield* Layer.buildWithScope(base, scope);
    /** Starts what decides who may read; again is a restart. */
    const bootGate = Layer.buildWithScope(
      ChatReadGateLive.pipe(Layer.provide(Layer.succeedContext(context))),
      scope,
    ).pipe(Effect.map((built) => Context.get(built, ChatReadGate)));
    const gate = yield* bootGate;
    const engine = Context.get(context, OrchestrationEngineService);
    const sql = Context.get(context, SqlClient.SqlClient);
    const devices = Context.get(context, RelayDeviceRepository);
    const settings = Context.get(context, ServerSettingsService);
    const { baseDir } = Context.get(context, ServerConfig);

    /** Starts what tells agents of answers and what finds chats; again is a restart. */
    const boot = Effect.gen(function* () {
      const bootScope = yield* Effect.scope;
      const booted = yield* Layer.buildWithScope(
        ChatFinderLive.pipe(
          Layer.provideMerge(ChatReadAnswersLive),
          Layer.provide(Layer.succeed(ChatReadGate, gate)),
          Layer.provide(Layer.succeedContext(context)),
        ),
        bootScope,
      );
      return {
        finder: Context.get(booted, ChatFinder),
        answers: Context.get(booted, ChatReadAnswers),
      };
    });

    const project = (projectId: ProjectId, title: string) =>
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make(`create-${projectId}`),
        projectId,
        title,
        // Inside the server's own temporary folder, which goes with the test.
        workspaceRoot: fs.mkdtempSync(path.join(baseDir, "project-")),
        defaultModelSelection: null,
        createdAt: AT,
      });
    yield* project(HOME, "Website");
    yield* project(OTHER, "Payments");

    const say = (
      threadId: string,
      messageId: string,
      text: string,
      more: {
        readonly at?: string;
        readonly role?: "user" | "assistant";
        readonly streaming?: boolean;
        readonly imported?: boolean;
        readonly sideTurnId?: string;
      } = {},
    ) => {
      const at = more.at ?? AT;
      return sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, imported, side_turn_id,
          created_at, updated_at
        ) VALUES (
          ${messageId}, ${threadId}, NULL, ${more.role ?? "assistant"}, ${text},
          ${more.streaming === true ? 1 : 0}, ${more.imported === true ? 1 : 0},
          ${more.sideTurnId ?? null}, ${at}, ${at}
        )
      `;
    };

    const chat = (
      threadId: string,
      title: string,
      projectId: ProjectId,
      ...messages: ReadonlyArray<string>
    ) =>
      Effect.gen(function* () {
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-${threadId}`),
          threadId: ThreadId.make(threadId),
          projectId,
          title,
          modelSelection: MODEL,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: AT,
        });
        yield* Effect.forEach(messages, (text, index) =>
          say(threadId, `${threadId}-m${index}`, text, {
            at: `2026-12-01T10:0${index + 1}:00.000Z`,
          }),
        );
      });

    const events = sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM orchestration_events
    `.pipe(Effect.map((rows) => rows[0]!.count));

    /** A linked computer's device here. */
    const addLink = (deviceId: string, readAccess: ChatReadAccess) =>
      Effect.gen(function* () {
        yield* devices.insertApproving({
          deviceId,
          requestId: `pairing-${deviceId}`,
          relayOrigin: "http://relay.test",
          label: "Mac",
          kind: "computer",
          platform: null,
          devicePublicKey: "key",
          grant: "peer",
          linkEnvironmentId: null,
          now: AT,
        });
        yield* devices.transition({ deviceId, from: ["approving"], to: "active", now: AT });
        yield* devices.setLinkSettings({ deviceId, access: "ask", readAccess, now: AT });
      });

    return {
      environmentId,
      label: options.label,
      peers,
      gate,
      engine,
      sql,
      devices,
      settings,
      boot,
      bootGate,
      project,
      say,
      chat,
      events,
      addLink,
    };
  });
type Computer = Effect.Success<ReturnType<typeof makeComputer>>;

/** Links `from` to `to`, whose own setting for it is `readAccess`. */
const linkTo = (
  from: Computer,
  to: Computer,
  readAccess: ChatReadAccess,
  more: Partial<Peer> = {},
) =>
  Effect.gen(function* () {
    yield* to.addLink(DEVICE, readAccess);
    const peer: Peer = { label: to.label, client: yield* connect(to), calls: 0, ...more };
    from.peers.set(to.environmentId, peer);
    return peer;
  });

const asker = (patch: Partial<ChatReadAsker> = {}): ChatReadAsker => ({
  threadId: ASKING,
  threadTitle: "Ship the release",
  participantId: null,
  agentName: "Astra",
  providerKey: "codex",
  providerName: "OpenAI (Codex)",
  lastUserMessageAt: null,
  ...patch,
});
const reader = (
  patch: Partial<ChatReadAsker> = {},
  here: Partial<NonNullable<ChatReader["here"]>> = {},
): ChatReader => ({
  asker: asker(patch),
  link: null,
  here: { projectId: HOME, limit: null, ...here },
});

/** Allows `allowed` on the computer's one open request, as a card showing all its chats would. */
const answer = (computer: Computer, allowed: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [request] = (yield* computer.gate.snapshot).requests;
    const requestId = request!.requestId;
    const seen = yield* computer.gate.requestChats(requestId);
    yield* computer.gate.respond({
      requestId,
      seenIds: seen.map((chat) => chat.threadId),
      allowedIds: allowed.map((id) => ThreadId.make(id)),
    });
    return requestId;
  });

const suite = it.layer(NodeServices.layer);
suite("agents reading other chats", (it) => {
  const scenario = <A, E>(
    name: string,
    body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>,
  ) =>
    it.effect(name, () =>
      TestClock.setTime(START).pipe(Effect.andThen(Effect.suspend(body)), Effect.scoped),
    );

  scenario(
    "says only that protected chats exist until the user ticks some, then reads just those",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
        yield* mac.chat(ASKING, "Ship the release", HOME, "Working on it.");
        yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "First.", "The canary went to 5%.");
        yield* mac.chat("chat-pay", "Salary review", OTHER, "The canary budget is private.");
        yield* mac.engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-deploy"),
          threadId: ThreadId.make("chat-deploy"),
        });
        const before = yield* mac.events;
        const { finder } = yield* mac.boot;

        const waiting = yield* finder.search(reader(), { query: "canary" });
        assert.deepEqual(waiting.chats, []);
        assert.equal(waiting.computers[0]?.status, "waiting_for_user");
        assert.include(waiting.detail, "No matches in the chats I could check.");
        // Nothing tells the agent whether a chat it may not read has the words.
        const unmatched = yield* finder.search(reader(), { query: "nothing says this" });
        assert.deepEqual(unmatched, waiting);

        const [request] = (yield* mac.gate.snapshot).requests;
        assert.equal(request?.chatCount, 2);
        assert.equal(request?.askerThreadTitle, "Ship the release");
        assert.equal(request?.providerName, "OpenAI (Codex)");
        assert.deepEqual(
          request?.purposes.map((purpose) => purpose.query),
          ["canary", "nothing says this"],
        );

        yield* answer(mac, ["chat-deploy"]);
        const allowed = yield* finder.search(reader(), { query: "canary" });
        assert.deepEqual(
          allowed.chats.map((chat) => [chat.threadId, chat.archived, chat.matches[0]?.messageId]),
          [["chat-deploy", true, "chat-deploy-m1"]],
        );
        assert.equal(
          allowed.chats[0]?.link,
          chatHref({ environmentId: "env-mac", threadId: "chat-deploy" }),
        );
        assert.equal(allowed.computers[0]?.status, "declined");
        assert.notInclude(JSON.stringify(allowed), "Salary");

        // The next look at what's new says this one left some out.
        const since = yield* finder.search(reader(), { since: allowed.checkpoint! });
        assert.include(since.computers[0]?.reason, "The check before couldn't read every chat");

        const read = yield* finder.read(reader(), { threadId: ThreadId.make("chat-deploy") });
        assert.equal(read.outcome, "ok");
        assert.deepEqual(
          read.messages.map((message) => message.text),
          ["First.", "The canary went to 5%."],
        );
        const denied = yield* finder.read(reader(), { threadId: ThreadId.make("chat-pay") });
        assert.equal(denied.outcome, "not_allowed");
        assert.notInclude(JSON.stringify(denied), "Salary");
        // A chat they turned down isn't asked about again until they write in the
        // asking chat, and a search needs them to have asked for it there.
        const later = reader({ lastUserMessageAt: "2026-12-29T09:30:00.000Z" });
        yield* finder.search(reader(), { askAgain: true });
        const followUp = yield* finder.search(later, {});
        assert.equal(followUp.computers[0]?.status, "declined");
        assert.deepEqual((yield* mac.gate.snapshot).requests, []);
        yield* finder.search(later, { askAgain: true });
        assert.equal((yield* mac.gate.snapshot).requests[0]?.chatCount, 1);
        // On the card again, it waits for an answer whatever the next search says.
        assert.equal((yield* finder.search(later, {})).computers[0]?.status, "waiting_for_user");

        // Reading wrote nothing to the chat it read, which is still archived.
        assert.equal(yield* mac.events, before);
        const [row] = yield* mac.sql<{ readonly archivedAt: string | null }>`
        SELECT archived_at AS "archivedAt" FROM projection_threads WHERE thread_id = 'chat-deploy'
      `;
        assert.isNotNull(row?.archivedAt);

        // Their newest answer counts, also once what it allowed has ended.
        yield* answer(mac, ["chat-pay"]);
        yield* TestClock.adjust(Duration.hours(25));
        yield* finder.search(later, {});
        assert.equal((yield* mac.gate.snapshot).requests[0]?.chatCount, 2);
      }),
  );

  scenario(
    "a permission holds for its chat, agent's provider and computer, for a day, while reading is on",
    () =>
      Effect.gen(function* () {
        const pc = yield* makeComputer({ id: "env-pc", label: "Build PC" });
        yield* pc.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
        yield* pc.addLink(DEVICE, "ask");
        yield* pc.addLink("device-laptop", "ask");
        const threadId = ThreadId.make("chat-deploy");
        const from = (deviceId: string, patch: Partial<ChatReadAsker> = {}): ChatReader => ({
          asker: asker(patch),
          link: { deviceId, label: "Mac", readAccess: "ask" },
        });
        const mayRead = (who: ChatReader) =>
          Effect.map(pc.gate.readable(who, [threadId]), (ids) => ids.length === 1);

        assert.isFalse(yield* mayRead(from(DEVICE)));
        yield* pc.gate.search(from(DEVICE), {});
        yield* answer(pc, ["chat-deploy"]);
        assert.isTrue(yield* mayRead(from(DEVICE)));
        assert.isFalse(yield* mayRead(from(DEVICE, { threadId: ThreadId.make("chat-else") })));
        assert.isFalse(yield* mayRead(from(DEVICE, { providerKey: "opencode/deepseek" })));
        assert.isFalse(yield* mayRead(from("device-laptop")));
        assert.isFalse(yield* mayRead(reader({}, { projectId: HOME })));
        // Nor when any of several chats could be asking; nobody is asked then either.
        assert.isFalse(yield* mayRead(from(DEVICE, { shared: true })));
        assert.deepInclude(yield* pc.gate.read(from(DEVICE, { shared: true }), { threadId }), {
          found: false,
          restricted: "cannot_ask",
        });
        assert.deepEqual((yield* pc.gate.snapshot).requests, []);

        yield* TestClock.adjust(Duration.hours(25));
        assert.isFalse(yield* mayRead(from(DEVICE)));

        // Off, and a link that is gone, both read nothing, whatever was allowed.
        yield* pc.gate.search(from(DEVICE), {});
        yield* answer(pc, ["chat-deploy"]);
        assert.isTrue(yield* mayRead(from(DEVICE)));
        yield* pc.devices.setLinkSettings({ deviceId: DEVICE, readAccess: "off", now: AT });
        assert.isFalse(yield* mayRead(from(DEVICE)));
        assert.deepEqual(yield* pc.gate.search(from(DEVICE), {}), { outcome: "off" });
        // Stopped before the permission itself was dropped: a restart drops it.
        yield* pc.bootGate;
        yield* pc.devices.setLinkSettings({ deviceId: DEVICE, readAccess: "ask", now: AT });
        assert.isFalse(yield* mayRead(from(DEVICE)));
        yield* pc.devices.setLinkSettings({ deviceId: DEVICE, readAccess: "allowed", now: AT });
        assert.isTrue(yield* mayRead(from(DEVICE)));
        yield* pc.devices.transition({
          deviceId: DEVICE,
          from: ["active"],
          to: "revoked",
          now: AT,
        });
        assert.isFalse(yield* mayRead(from(DEVICE)));
      }),
  );

  scenario("turning reading off here ends what was allowed", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
      yield* mac.chat(ASKING, "Ship the release", HOME);
      yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
      yield* mac.gate.search(reader(), {});
      yield* answer(mac, ["chat-deploy"]);
      assert.equal((yield* mac.gate.snapshot).grants.length, 1);
      yield* mac.settings.updateSettings({ agentChatReading: "off" });
      yield* eventually(
        Effect.map(mac.gate.snapshot, ({ grants }) => grants.length === 0),
        "the permission is gone",
      );
      // Trying ids says nothing of which chats are here.
      const { finder } = yield* mac.boot;
      const refused = yield* finder.read(reader(), { threadId: ThreadId.make("chat-deploy") });
      assert.equal(refused.outcome, "off");
      assert.deepEqual(
        yield* finder.read(reader(), { threadId: ThreadId.make("chat-nowhere") }),
        refused,
      );
      yield* mac.settings.updateSettings({ agentChatReading: "ask" });
      assert.deepEqual(yield* mac.gate.readable(reader(), [ThreadId.make("chat-deploy")]), []);
    }),
  );

  scenario("a chat that joins after the card was read is asked about on its own", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
      yield* mac.chat(ASKING, "Ship the release", HOME);
      yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
      yield* mac.gate.search(reader(), {});
      const [request] = (yield* mac.gate.snapshot).requests;
      const seen = yield* mac.gate.requestChats(request!.requestId);

      yield* mac.chat("chat-pay", "Salary review", OTHER, "Private.");
      yield* mac.gate.search(reader(), {});
      yield* mac.gate.respond({
        requestId: request!.requestId,
        seenIds: seen.map((chat) => chat.threadId),
        // An id the card never showed can't be slipped in.
        allowedIds: [ThreadId.make("chat-deploy"), ThreadId.make("chat-pay")],
      });
      assert.deepEqual(
        yield* mac.gate.readable(reader(), [
          ThreadId.make("chat-deploy"),
          ThreadId.make("chat-pay"),
        ]),
        [ThreadId.make("chat-deploy")],
      );
      const [next] = (yield* mac.gate.snapshot).requests;
      assert.notEqual(next?.requestId, request?.requestId);
      assert.deepEqual(
        (yield* mac.gate.requestChats(next!.requestId)).map((chat) => chat.threadId),
        [ThreadId.make("chat-pay")],
      );
      const [state] = yield* mac.gate.requestStates(null, [request!.requestId]);
      assert.equal(state?.carriedTo, next?.requestId);
    }),
  );

  scenario("a full request still takes a chat the agent asks for by id", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
      yield* mac.chat(ASKING, "Ship the release", HOME);
      yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
      yield* mac.chat("chat-old", "Old plan", OTHER, "Last year.");
      yield* mac.chat("chat-pay", "Salary review", OTHER, "Private.");
      yield* mac.gate.search(reader(), {});
      const [request] = (yield* mac.gate.snapshot).requests;
      const full = [
        ...Array.from({ length: CHAT_READ_REQUEST_MAX_CHATS - 2 }, (_, index) => `chat-${index}`),
        "chat-pay",
        "chat-old",
      ];
      yield* mac.sql`UPDATE chat_read_requests SET thread_ids_json = ${JSON.stringify(full)}`;
      // One it lists already keeps its place when the next takes another's.
      for (const id of ["chat-old", "chat-deploy"]) {
        const read = yield* mac.gate.read(reader(), { threadId: ThreadId.make(id) });
        assert.deepInclude(read, { found: true, requestId: request!.requestId });
      }
      assert.equal((yield* mac.gate.snapshot).requests[0]?.chatCount, CHAT_READ_REQUEST_MAX_CHATS);
      assert.deepEqual(
        (yield* mac.gate.requestChats(request!.requestId))
          .map((chat) => chat.threadId as string)
          .toSorted(),
        ["chat-deploy", "chat-old"],
      );
      // A no from a card drawn before that still counts for the chat it lost.
      yield* mac.gate.respond({
        requestId: request!.requestId,
        seenIds: [ThreadId.make("chat-pay"), ThreadId.make("chat-old")],
        allowedIds: [],
      });
      yield* mac.gate.search(reader(), {});
      const [next] = (yield* mac.gate.snapshot).requests;
      assert.deepEqual(
        (yield* mac.gate.requestChats(next!.requestId)).map((chat) => chat.threadId as string),
        ["chat-deploy"],
      );
    }),
  );

  scenario(
    "an agent limited by outside work stays in its projects, over Allowed and earlier permissions",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeComputer({ id: "env-mac", label: "Mac", access: "allowed" });
        const pc = yield* makeComputer({ id: "env-pc", label: "Build PC" });
        const peer = yield* linkTo(mac, pc, "allowed");
        yield* mac.chat(ASKING, "Ship the release", HOME);
        yield* mac.chat("chat-near", "Navbar", HOME, "The canary bar.");
        yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
        yield* pc.chat("chat-there", "On the PC", OTHER, "A canary there.");
        const { finder } = yield* mac.boot;
        const limited = reader({}, { limit: { names: ["Hermes"], projectIds: new Set([HOME]) } });

        const found = yield* finder.search(limited, { query: "canary" });
        assert.deepEqual(
          found.chats.map((chat) => chat.threadId),
          ["chat-near"],
        );
        assert.equal(found.computers[0]?.status, "partly");
        assert.include(found.detail, "Hermes");
        const read = yield* finder.read(limited, { threadId: ThreadId.make("chat-deploy") });
        assert.equal(read.outcome, "not_allowed");
        const there = yield* finder.read(limited, { threadId: ThreadId.make("chat-there") });
        assert.equal(there.outcome, "not_allowed");
        const named = yield* finder.search(limited, { computer: "Build PC" });
        assert.equal(named.outcome, "refused");
        assert.notInclude(named.detail, "Build PC");
        assert.equal(peer.calls, 0);

        // A grant for every project still leaves out General Chats.
        const general = ProjectId.make("project-general");
        yield* mac.project(general, "General");
        yield* mac.sql`
          UPDATE projection_projects SET kind = 'general-chat' WHERE project_id = ${general}
        `;
        yield* mac.chat("chat-private", "Doctor", general, "A canary of my own.");
        const everywhere = reader({}, { limit: { names: ["Hermes"], projectIds: null } });
        const wide = yield* finder.search(everywhere, { query: "canary" });
        assert.sameMembers(
          wide.chats.map((chat) => chat.threadId as string),
          ["chat-near", "chat-deploy"],
        );
        const personal = yield* finder.read(everywhere, {
          threadId: ThreadId.make("chat-private"),
        });
        assert.equal(personal.outcome, "not_allowed");
      }),
  );

  scenario("lists every chat once across pages while new messages arrive", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac", access: "allowed" });
      yield* mac.chat(ASKING, "Ship the release", HOME);
      const ids = Array.from(
        { length: 47 },
        (_, index) => `chat-${String(index).padStart(2, "0")}`,
      );
      for (const id of ids) yield* mac.chat(id, `Chat ${id}`, OTHER, "The canary went out.");
      const { finder } = yield* mac.boot;
      for (const start of [{}, { query: "canary" }]) {
        const seen: Array<string> = [];
        let next: string | undefined;
        let pages = 0;
        do {
          const page = yield* finder.search(reader(), next === undefined ? start : { next });
          seen.push(...page.chats.map((chat) => chat.threadId));
          next = page.next;
          pages += 1;
          // One already listed and one still to come both get a newer match,
          // and one a reply that is only being written.
          const at = "2026-12-29T08:00:00.000Z";
          const late = `${start.query ?? "all"}-${pages}`;
          yield* mac.say("chat-00", `late-first-${late}`, "Another canary.", { at });
          yield* mac.say("chat-46", `late-last-${late}`, "Another canary.", { at });
          yield* mac.say("chat-45", `writing-${late}`, "A can", { at, streaming: true });
        } while (next !== undefined);
        assert.equal(pages, 3);
        assert.deepEqual(seen.toSorted(), ids);
      }
    }),
  );

  scenario(
    "finds what changed since an earlier search, with an answer that was still being written",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeComputer({ id: "env-mac", label: "Mac", access: "allowed" });
        yield* mac.chat(ASKING, "Ship the release", HOME);
        yield* mac.chat("chat-deploy", "Deploy notes", OTHER, "Old news.");
        yield* mac.chat("chat-quiet", "Quiet", OTHER, "Nothing here.");
        yield* mac.say("chat-deploy", "being-written", "Half an ans", { streaming: true });
        const { finder } = yield* mac.boot;
        const first = yield* finder.search(reader(), {});
        assert.equal(first.chats.length, 2);
        const checkpoint = first.checkpoint!;
        const nothing = yield* finder.search(reader(), { since: checkpoint });
        assert.deepEqual(nothing.chats, []);
        assert.equal(nothing.detail, "Nothing new since then.");

        // It finishes with the time it was started at, before the check.
        yield* mac.sql`
        UPDATE projection_thread_messages SET text = 'The whole answer.', is_streaming = 0
        WHERE message_id = 'being-written'
      `;
        const changed = yield* finder.search(reader(), { since: checkpoint });
        assert.deepEqual(
          changed.chats.map((chat) => [chat.threadId, chat.matches.map((match) => match.snippet)]),
          [["chat-deploy", ["The whole answer."]]],
        );

        // A plan is news too.
        yield* mac.sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id, thread_id, turn_id, plan_markdown, created_at, updated_at
        ) VALUES ('plan-1', 'chat-quiet', NULL, 'Roll it back.', ${AT}, ${AT})
      `;
        const planned = yield* finder.search(reader(), { since: changed.checkpoint! });
        assert.deepEqual(
          planned.chats.map((chat) => [chat.threadId, chat.matches[0]?.messageId]),
          [["chat-quiet", "plan:plan-1"]],
        );
      }),
  );

  scenario(
    "one computer offline, one waiting and one too old don't hold back the one that may be read",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeComputer({ id: "env-mac", label: "Mac", access: "allowed" });
        yield* mac.chat(ASKING, "Ship the release", HOME);
        const [open, asks, away, old] = yield* Effect.forEach(
          [
            ["env-open", "Open PC"],
            ["env-asks", "Asking PC"],
            ["env-away", "Away PC"],
            ["env-old", "Old PC"],
          ] as const,
          ([id, label]) => makeComputer({ id, label }),
        );
        for (const pc of [open!, asks!, away!, old!]) {
          yield* pc.chat(`chat-${pc.environmentId}`, "Deploy", OTHER, "The canary went to 5%.");
        }
        yield* linkTo(mac, open!, "allowed");
        yield* linkTo(mac, asks!, "ask");
        yield* linkTo(mac, away!, "allowed", { offline: true });
        const oldPeer = yield* linkTo(mac, old!, "allowed", { old: true });
        const { finder, answers } = yield* mac.boot;

        const found = yield* finder.search(reader(), { query: "canary" });
        assert.deepEqual(
          found.chats.map((chat) => [chat.threadId, chat.computer]),
          [["chat-env-open", "Open PC"]],
        );
        assert.deepEqual(
          Object.fromEntries(found.computers.map((entry) => [entry.computer, entry.status])),
          {
            Mac: "checked",
            "Open PC": "checked",
            "Asking PC": "waiting_for_user",
            "Away PC": "offline",
            "Old PC": "too_old",
          },
        );
        assert.equal(oldPeer.calls, 0);
        const read = yield* finder.read(reader(), { threadId: ThreadId.make("chat-env-open") });
        assert.equal(read.outcome, "ok");
        assert.deepInclude(read.thread, { title: "Deploy", computer: "Open PC" });
        assert.equal(read.messages[0]?.text, "The canary went to 5%.");
        // The app can say where the open request is waiting.
        const waiting = yield* answers.waiting.pipe(Stream.runHead);
        assert.deepEqual(
          Option.getOrThrow(waiting).map((entry) => [entry.threadId, entry.computer]),
          [[ASKING, "Asking PC"]],
        );

        // What's new since then still has all of the computers that weren't checked.
        mac.peers.get("env-away")!.offline = false;
        const later = yield* finder.search(reader(), { since: found.checkpoint!, query: "canary" });
        assert.deepEqual(
          later.chats.map((chat) => chat.computer),
          ["Away PC"],
        );
        const missing = yield* finder.read(reader(), { threadId: ThreadId.make("chat-nowhere") });
        assert.equal(missing.outcome, "refused");
        assert.include(missing.detail, "Old PC");
      }),
  );

  scenario("counts a moved chat once, with its later replies and what the move left behind", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac", access: "allowed" });
      const pc = yield* makeComputer({ id: "env-pc", label: "Build PC" });
      const peer = yield* linkTo(mac, pc, "allowed");
      yield* mac.chat(ASKING, "Ship the release", HOME);
      yield* mac.chat(
        "chat-left",
        "Deploy notes",
        OTHER,
        ...["1%", "2%", "3%", "5%"].map((share) => `The canary went to ${share}.`),
      );
      yield* mac.sql`
        UPDATE projection_threads SET move_json = ${JSON.stringify({
          target: { environmentId: "env-pc", label: "Build PC" },
          movedAway: { threadId: "chat-moved", movedAt: "2026-12-02T10:00:00.000Z" },
        })} WHERE thread_id = 'chat-left'
      `;
      yield* pc.chat("chat-moved", "Deploy notes", OTHER);
      yield* pc.say("chat-moved", "moved-1", "The canary went to 5%.", { imported: true });
      yield* pc.say("chat-moved", "moved-2", "The canary went to 100%.", {
        at: "2026-12-03T10:00:00.000Z",
      });
      const { finder } = yield* mac.boot;
      const both = yield* finder.search(reader(), { query: "canary" });
      assert.deepEqual(
        both.chats.map((chat) => [chat.threadId, chat.matches.map((match) => match.messageId)]),
        [["chat-moved", ["moved-2", "moved-1"]]],
      );

      // Older than what went along, which must not crowd it out.
      yield* mac.say("chat-left", "side", "A side answer on the canary.", { sideTurnId: "side-1" });
      const withSide = yield* finder.search(reader(), { query: "canary" });
      assert.deepEqual(
        withSide.chats.map((chat) => [chat.threadId, chat.matches.map((match) => match.messageId)]),
        [
          ["chat-moved", ["moved-2", "moved-1"]],
          ["chat-left", ["side"]],
        ],
      );

      // The other copy can't be checked: all of this one counts, and says so.
      peer.offline = true;
      const alone = yield* finder.search(reader(), { query: "canary" });
      assert.deepEqual(
        alone.chats.map((chat) => [chat.threadId, chat.matches.length]),
        [["chat-left", 3]],
      );
      assert.include(alone.chats[0]?.note, "Continued on Build PC");
    }),
  );

  scenario(
    "tells the asking agent once when a linked computer's user allows it, also after a restart",
    () =>
      Effect.gen(function* () {
        const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
        const pc = yield* makeComputer({ id: "env-pc", label: "Build PC" });
        yield* linkTo(mac, pc, "ask");
        yield* mac.chat(ASKING, "Ship the release", HOME);
        yield* pc.chat("chat-deploy", "Deploy notes", OTHER, "The canary went to 5%.");
        const told = mac.sql<{ readonly payload: string }>`
        SELECT payload_json AS "payload" FROM orchestration_events
        WHERE stream_id = ${ASKING} AND payload_json LIKE '%chat-read-answer:%'
          AND payload_json LIKE '%you can read%'
      `;
        const asks = mac.sql`SELECT * FROM chat_read_asks`;

        const requestId = yield* Effect.scoped(
          Effect.gen(function* () {
            const { finder, answers } = yield* mac.boot;
            yield* finder.search(reader(), { computer: "Build PC" });
            const [request] = (yield* pc.gate.snapshot).requests;
            assert.equal(request?.from?.label, "Mac");
            assert.equal(request?.askerThreadId, ASKING);
            assert.equal((yield* told).length, 0);
            const answered = yield* answer(pc, ["chat-deploy"]);
            yield* answers.nudge;
            yield* eventually(
              Effect.gen(function* () {
                yield* TestClock.adjust(Duration.seconds(1));
                return (yield* told).length > 0 && (yield* asks).length === 0;
              }),
              "the agent is told",
            );
            return answered;
          }),
        );
        const sent = yield* told;
        assert.equal(sent.length, 1);
        assert.include(sent[0]?.payload, "1 chat on Build PC");

        // Stopped after sending it and before writing that down; it told of
        // another computer's yes too, which sorts first now.
        for (const [id, request] of [
          ["env-pc", requestId],
          ["env-attic", "0-request"],
        ] as const) {
          yield* mac.sql`
          INSERT INTO chat_read_asks (
            environment_id, request_id, participant_id, thread_id, computer, told_key, allowed,
            created_at, expires_at
          ) VALUES (
            ${id}, ${request}, '', ${ASKING}, 'Build PC', ${`env-pc:${requestId}:`}, 1,
            ${AT}, '2027-01-01T00:00:00.000Z'
          )
        `;
        }
        yield* mac.boot;
        yield* eventually(
          Effect.gen(function* () {
            yield* TestClock.adjust(Duration.seconds(1));
            return (yield* asks).length === 0;
          }),
          "the ask is settled",
        );
        assert.equal((yield* told).length, 1);
      }),
  );

  scenario("a linked computer that never stops answering wakes nobody and is given up on", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
      const pc = yield* makeComputer({ id: "env-pc", label: "Build PC" });
      const peer = yield* linkTo(mac, pc, "ask");
      yield* mac.chat(ASKING, "Ship the release", HOME);
      let asked = 0;
      mac.peers.set(pc.environmentId, {
        ...peer,
        client: {
          ...peer.client,
          "peer.chats.requests": ({ requestIds }: { requestIds: ReadonlyArray<string> }) =>
            Effect.sync(() => {
              asked += 1;
              return {
                requests: requestIds.map((requestId) => ({
                  requestId,
                  state: "allowed",
                  allowed: 0,
                  carriedTo: `request-${asked}`,
                })),
              };
            }),
        } as unknown as PeerClient,
      });
      const { answers } = yield* mac.boot;
      yield* answers.await({
        environmentId: pc.environmentId,
        requestId: ChatReadRequestId.make("request-0"),
        threadId: ASKING,
        participantId: null,
        computer: "Build PC",
      });
      yield* eventually(
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.seconds(10));
          return (yield* mac.sql`SELECT * FROM chat_read_asks`).length === 0;
        }),
        "it is given up on",
      );
      assert.isAtMost(asked, 11);
      assert.deepEqual(
        yield* mac.sql`
          SELECT 1 FROM orchestration_events WHERE payload_json LIKE '%chat-read-answer:%'
        `,
        [],
      );
    }),
  );

  scenario("naming its own project finds others of that name too, and asks about none", () =>
    Effect.gen(function* () {
      const mac = yield* makeComputer({ id: "env-mac", label: "Mac" });
      const docs = ProjectId.make("project-docs");
      yield* mac.project(docs, "Website docs");
      yield* mac.chat(ASKING, "Ship the release", HOME);
      yield* mac.chat("chat-near", "Navbar", HOME, "The canary bar.");
      yield* mac.chat("chat-docs", "Docs", docs, "A canary page.");
      const { finder } = yield* mac.boot;
      const find = Effect.map(
        finder.search(reader(), { query: "canary", project: "website" }),
        (found) => ({
          chats: found.chats.map((chat) => chat.threadId as string).toSorted(),
          status: found.computers[0]?.status,
          reason: found.computers[0]?.reason,
          checkpoint: found.checkpoint,
        }),
      );
      const own = yield* find;
      assert.deepEqual(own.chats, ["chat-near"]);
      assert.equal(own.status, "partly");
      assert.include(own.reason, "the user isn't asked about any other");
      // The next look at what's new says older messages elsewhere weren't covered.
      const since = yield* finder.search(reader(), {
        project: "website",
        since: own.checkpoint!,
      });
      assert.include(since.computers[0]?.reason, "The check before couldn't read every chat");
      assert.deepEqual((yield* mac.gate.snapshot).requests, []);
      // The same words when no other project has the name, so they give none away.
      const pc = yield* makeComputer({ id: "env-pc", label: "Mac" });
      yield* pc.chat("chat-near", "Navbar", HOME, "The canary bar.");
      const alone = yield* (yield* pc.boot).finder.search(reader(), {
        query: "canary",
        project: "website",
      });
      assert.equal(alone.computers[0]?.reason, own.reason);
      yield* mac.settings.updateSettings({ agentChatReading: "allowed" });
      assert.deepInclude(yield* find, {
        chats: ["chat-docs", "chat-near"],
        status: "checked",
        reason: undefined,
      });
    }),
  );
});

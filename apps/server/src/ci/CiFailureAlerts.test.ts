import {
  type CiAccess,
  type CiAlertsSnapshot,
  type CiRepository,
  CiRun,
  CiServiceError,
  ProjectId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { type PushNotice, PushAlerts, type PushNoticeResult } from "../pushAlerts/PushAlerts.ts";
import * as CiFailureAlerts from "./CiFailureAlerts.ts";
import { CiService } from "./CiService.ts";

const START = Date.parse("2026-12-23T12:00:00Z");
const PROJECT = ProjectId.make("project-1");

const decodeRun = Schema.decodeUnknownSync(CiRun);

const repositoryNamed = (name: string): CiRepository => ({
  projectId: PROJECT,
  projectTitle: "Project",
  provider: "github",
  host: "github.com",
  repository: name,
});

/** A host with runs the test changes, phones that answer as told, and one database. */
const makeHarness = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  const database = yield* Layer.build(SqlitePersistenceMemory);
  const runs = new Map<string, CiRun[]>();
  const host = {
    repositories: [repositoryNamed("owner/repo")],
    admin: true,
    /** What reading the account's access answers instead, when set. */
    accessError: null as CiServiceError["reason"] | null,
    /** Repositories whose reads fail. */
    broken: new Set<string>(),
    /** Repositories the host says don't exist. */
    refused: new Set<string>(),
    holdingBack: false,
    /** Runs during the last read of a look, before anything is saved. */
    duringLook: Effect.void as Effect.Effect<void>,
    /** When a run's jobs ended, by id. The others end as the run changes. */
    jobsEnded: new Map<string, string>(),
    requests: 0,
  };
  const phone = {
    /** What each registration answers. */
    answers: new Map<string, PushNoticeResult["outcome"]>([["phone-1", "delivered"]]),
    sent: [] as Array<{ readonly to: string; readonly notice: PushNotice }>,
  };
  let nextId = 100;

  /** Adds a run that was created and ended now, or `agoMinutes` ago. */
  const addRun = (
    status: CiRun["status"],
    overrides: Partial<CiRun> & { readonly in?: string; readonly agoMinutes?: number } = {},
  ) =>
    Effect.gen(function* () {
      const { in: name = "owner/repo", agoMinutes = 0, ...fields } = overrides;
      const at = new Date((yield* Clock.currentTimeMillis) - agoMinutes * 60_000).toISOString();
      nextId += 1;
      const run = decodeRun({
        id: String(nextId),
        attempt: 1,
        number: nextId,
        title: "Desktop Release nightly",
        workflowId: "7",
        workflowName: "Desktop Release",
        workflowPath: null,
        event: "schedule",
        kind: "main",
        status,
        branch: "main",
        commitSha: "abc",
        actor: null,
        pullRequestNumber: null,
        createdAt: at,
        startedAt: at,
        updatedAt: at,
        url: "https://github.com/owner/repo/actions/runs/1",
        ...fields,
      });
      runs.set(name, [...(runs.get(name) ?? []), run]);
      return run;
    });
  const changeRun = (id: string, change: Partial<CiRun>) =>
    Effect.gen(function* () {
      const updatedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      for (const [name, list] of runs) {
        runs.set(
          name,
          list.map((run) => (run.id === id ? { ...run, updatedAt, ...change } : run)),
        );
      }
    });

  const failed = (reason: CiServiceError["reason"]) =>
    new CiServiceError({ operation: "test", detail: "No.", reason });
  const asked = (name: string) =>
    Effect.suspend(() => {
      host.requests += 1;
      if (host.refused.has(name)) return Effect.fail(failed("not-found"));
      return host.broken.has(name) ? Effect.fail(failed("failed")) : Effect.void;
    });
  const outside = Layer.mergeAll(
    Layer.mock(CiService)({
      repositories: () => Effect.sync(() => ({ repositories: host.repositories })),
      access: () =>
        Effect.suspend((): Effect.Effect<CiAccess, CiServiceError> =>
          host.accessError !== null
            ? Effect.fail(failed(host.accessError))
            : Effect.succeed({
                canWrite: true,
                canAdminister: host.admin,
                defaultBranch: "main",
              }),
        ),
      scanRuns: (ref, query) =>
        Effect.gen(function* () {
          yield* asked(ref.repository);
          const matching = (runs.get(ref.repository) ?? [])
            .filter(
              (run) =>
                (query.branch === undefined || run.branch === query.branch) &&
                (query.workflowId === undefined || run.workflowId === query.workflowId) &&
                (query.event === undefined || run.kind === query.event) &&
                (query.failedOnly !== true || run.status === "failure") &&
                (query.createdSince === undefined ||
                  Date.parse(run.createdAt) >= Date.parse(query.createdSince)),
            )
            .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
          const end = query.page * query.perPage;
          return {
            runs: matching.slice(end - query.perPage, end),
            hasMore: matching.length > end,
          };
        }),
      releaseEvents: () => Effect.succeed(["release"]),
      readRun: (ref, id) =>
        Effect.gen(function* () {
          yield* asked(ref.repository);
          const run = runs.get(ref.repository)?.find((entry) => entry.id === id);
          return run ?? (yield* failed("not-found"));
        }),
      failureOf: () =>
        Effect.suspend(() => host.duringLook).pipe(
          Effect.as({ job: "Build Windows x64 installer", step: null }),
        ),
      jobsEndedAt: (ref, { id }) =>
        Effect.sync(
          () =>
            host.jobsEnded.get(id) ??
            runs.get(ref.repository)?.find((run) => run.id === id)?.updatedAt ??
            null,
        ),
      holdingBack: () => Effect.sync(() => host.holdingBack),
    }),
    Layer.mock(PushAlerts)({
      hasPhone: Effect.sync(() => phone.answers.size > 0),
      sendNotice: (notice, settled) =>
        Effect.sync(() =>
          [...phone.answers]
            .filter(([registrationId]) => !settled.has(registrationId))
            .map(([registrationId, outcome]) => {
              phone.sent.push({ to: registrationId, notice });
              return { registrationId, outcome };
            }),
        ),
    }),
  );

  /** Lets the watcher work through `minutes`. */
  const pass = (minutes: number) =>
    Effect.gen(function* () {
      for (let elapsed = 0; elapsed < minutes * 2; elapsed += 1) {
        yield* TestClock.adjust("30 seconds");
        for (let turn = 0; turn < 40; turn += 1) yield* Effect.yieldNow;
      }
    });

  /** Starts the server's part; `stop` is a shutdown, or a computer going to sleep. */
  const start = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* CiFailureAlerts.layer.pipe(
      Layer.provide(outside),
      Layer.provide(Layer.succeedContext(database)),
      Layer.buildWithScope(scope),
    );
    const alerts = Context.get(context, CiFailureAlerts.CiFailureAlerts);
    const snapshot: Effect.Effect<CiAlertsSnapshot, CiServiceError> = alerts
      .snapshots({})
      .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    return { alerts, snapshot, stop: Scope.close(scope, Exit.void) };
  });

  return { host, phone, addRun, changeRun, pass, start };
});

const runIds = (snapshot: CiAlertsSnapshot) => snapshot.failures.map(({ runId }) => runId);

it.effect("alerts once for a break, says what failed, and not again after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, pass, start } = yield* makeHarness;
      const first = yield* start;
      yield* pass(2);
      const broken = yield* addRun("failure");
      yield* pass(4);
      assert.deepStrictEqual(phone.sent, [
        {
          to: "phone-1",
          notice: {
            title: "Desktop Release nightly failed",
            body: "owner/repo: Build Windows x64 installer",
            alertId: `github.com/owner/repo/${broken.id}/1`,
            projectId: PROJECT,
            ciPath: `/ci/github.com/owner/repo/${broken.id}`,
            expiresAtMs: Date.parse(broken.updatedAt) + 2 * 60 * 60_000,
          },
        },
      ]);

      yield* addRun("failure");
      yield* pass(4);
      yield* first.stop;
      const second = yield* start;
      yield* pass(7);
      assert.strictEqual(phone.sent.length, 1);
      const snapshot = yield* second.snapshot;
      assert.deepStrictEqual(runIds(snapshot), [broken.id]);
      assert.strictEqual(snapshot.failures[0]?.job, "Build Windows x64 installer");
      // An app that starts together with the server doesn't take it for news.
      assert.isFalse(snapshot.failures[0]?.announce);
      yield* second.stop;
    }),
  ),
);

it.effect("only lists what was already broken at the first look", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, pass, start } = yield* makeHarness;
      const broken = yield* addRun("failure", { agoMinutes: 10 });
      // An older run that failed again shortly before: the first look's search
      // finds it, and the second one's reaches back far enough to find it too.
      const again = yield* addRun("failure", {
        agoMinutes: 30 * 60,
        workflowId: "8",
        attempt: 2,
        updatedAt: new Date(START - 25 * 60_000).toISOString(),
      });
      const { snapshot } = yield* start;
      yield* pass(10);
      const { failures } = yield* snapshot;
      assert.deepStrictEqual(
        failures.map(({ runId, announce, seen }) => ({ runId, announce, seen })),
        [
          { runId: broken.id, announce: false, seen: false },
          { runId: again.id, announce: false, seen: false },
        ],
      );
      assert.strictEqual(phone.sent.length, 0);
    }),
  ),
);

it.effect("tries a failed send again after a restart, only for the phone that missed it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, pass, start } = yield* makeHarness;
      phone.answers.set("phone-2", "retry");
      const first = yield* start;
      yield* pass(2);
      yield* addRun("failure");
      yield* pass(3);
      yield* first.stop;
      phone.sent.length = 0;

      const second = yield* start;
      yield* pass(4);
      assert.isAbove(phone.sent.length, 0);
      assert.deepStrictEqual([...new Set(phone.sent.map(({ to }) => to))], ["phone-2"]);

      phone.answers.set("phone-2", "delivered");
      yield* pass(4);
      phone.sent.length = 0;
      yield* pass(10);
      assert.strictEqual(phone.sent.length, 0);
      yield* second.stop;
    }),
  ),
);

it.effect("gives up on a phone two hours after the failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, pass, start } = yield* makeHarness;
      phone.answers.set("phone-1", "retry");
      yield* start;
      yield* pass(2);
      const { updatedAt } = yield* addRun("failure");
      yield* pass(115);
      assert.isAbove(phone.sent.length, 10);
      yield* pass(8);
      phone.sent.length = 0;
      phone.answers.set("phone-1", "delivered");
      yield* pass(10);
      assert.isAbove(yield* Clock.currentTimeMillis, Date.parse(updatedAt) + 2 * 60 * 60_000);
      assert.strictEqual(phone.sent.length, 0);
    }),
  ),
);

it.effect("finds a failure from hours asleep that newer runs pushed off the first page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, pass, start } = yield* makeHarness;
      const first = yield* start;
      yield* pass(2);
      yield* first.stop;
      yield* TestClock.adjust("10 hours");
      const broken = yield* addRun("timed-out", { agoMinutes: 8 * 60 });
      for (let index = 0; index < 150; index += 1) {
        yield* addRun("success", {
          agoMinutes: 400 - index,
          workflowId: "8",
          kind: "pull-request",
          event: "pull_request",
          branch: "feature",
        });
      }

      const second = yield* start;
      yield* pass(2);
      const { failures } = yield* second.snapshot;
      assert.deepStrictEqual(
        failures.map(({ runId, announce }) => ({ runId, announce })),
        [{ runId: broken.id, announce: true }],
      );
      // Eight hours old: in the app, not on the phone.
      assert.strictEqual(phone.sent.length, 0);
      yield* second.stop;
    }),
  ),
);

it.effect(
  "a failure stays news when more ran since than the host lists, unless one of them fixed it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { addRun, pass, start } = yield* makeHarness;
        yield* addRun("success", { workflowId: "8", agoMinutes: 5 });
        const first = yield* start;
        yield* pass(2);
        yield* first.stop;
        yield* TestClock.adjust("10 hours");
        const broken = yield* addRun("failure", { agoMinutes: 8 * 60 });
        yield* addRun("failure", { workflowId: "8", agoMinutes: 8 * 60 });
        yield* addRun("success", { workflowId: "8", agoMinutes: 7 * 60 });
        for (let index = 0; index < 1_000; index += 1) {
          yield* addRun("success", { agoMinutes: 60, workflowId: "9", kind: "other" });
        }
        const second = yield* start;
        yield* pass(5);
        assert.deepStrictEqual(
          (yield* second.snapshot).failures.map(({ runId, announce }) => ({ runId, announce })),
          [{ runId: broken.id, announce: true }],
        );
        yield* second.stop;
      }),
    ),
);

it.effect("announces a release that waited seven hours and then failed, also after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, changeRun, pass, start } = yield* makeHarness;
      const first = yield* start;
      yield* pass(2);
      const release = { kind: "release", event: "release", status: "waiting" } as const;
      const early = yield* addRun("waiting", { ...release, branch: "v1.0.0" });
      const late = yield* addRun("waiting", { ...release, branch: "v1.0.0", workflowId: "8" });
      yield* pass(20);
      // The list moves on past them.
      yield* addRun("success", { workflowId: "9" });
      yield* pass(400);
      // A timeout, which the host's list of failures leaves out.
      yield* changeRun(early.id, { status: "timed-out" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* first.snapshot), [early.id]);
      assert.strictEqual(phone.sent.length, 1);

      yield* first.stop;
      yield* changeRun(late.id, { status: "timed-out" });
      const second = yield* start;
      yield* pass(4);
      assert.sameMembers(runIds(yield* second.snapshot), [early.id, late.id]);
      assert.strictEqual(phone.sent.length, 2);
      yield* second.stop;
    }),
  ),
);

it.effect("finds old runs that failed again on a tag, and behind a page of others", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, changeRun, pass, start } = yield* makeHarness;
      const agoMinutes = 3 * 24 * 60;
      const tag = yield* addRun("cancelled", {
        agoMinutes,
        kind: "release",
        event: "release",
        branch: "v2.0.0",
      });
      const main = yield* addRun("cancelled", { agoMinutes, workflowId: "8" });
      const laterTag = yield* addRun("waiting", {
        agoMinutes,
        kind: "release",
        event: "push",
        branch: "v3.0.0",
        workflowId: "9",
        passedSoFar: true,
      });
      const { snapshot } = yield* start;
      yield* pass(2);
      yield* changeRun(tag.id, { attempt: 2, status: "failure" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* snapshot), [tag.id]);

      for (let index = 0; index < 100; index += 1) {
        yield* addRun("failure", { kind: "pull-request", event: "pull_request", branch: "topic" });
      }
      yield* changeRun(main.id, { attempt: 2, status: "failure" });
      // Someone pressed its manual step after all.
      yield* changeRun(laterTag.id, { status: "failure", passedSoFar: false });
      yield* pass(4);
      assert.sameMembers(runIds(yield* snapshot), [tag.id, main.id, laterTag.id]);
      assert.strictEqual(phone.sent.length, 3);
    }),
  ),
);

it.effect("takes no run for news because the host changed its date long after it failed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, phone, addRun, changeRun, pass, start } = yield* makeHarness;
      // GitHub changes a run when it deletes its logs, 90 days later by default.
      const old = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7], (workflow) =>
        addRun("failure", { agoMinutes: 90 * 24 * 60, workflowId: `2${workflow}` }),
      );
      for (const { id, updatedAt } of old) host.jobsEnded.set(id, updatedAt);
      yield* changeRun(old[0]!.id, {});
      const { snapshot } = yield* start;
      yield* pass(5);
      assert.deepStrictEqual(runIds(yield* snapshot), []);

      for (const { id } of old.slice(1)) yield* changeRun(id, {});
      const again = yield* addRun("cancelled", { agoMinutes: 3 * 24 * 60, workflowId: "8" });
      yield* changeRun(again.id, { attempt: 2, status: "failure" });
      yield* pass(4);
      // They don't take the turn of one that did fail now.
      assert.deepStrictEqual(runIds(yield* snapshot), [again.id]);
      assert.strictEqual(phone.sent.length, 1);
    }),
  ),
);

it.effect("checks more old failures than one look can over the next ones", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { addRun, changeRun, pass, start } = yield* makeHarness;
      const old = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7], (workflow) =>
        addRun("cancelled", { agoMinutes: 3 * 24 * 60, workflowId: `2${workflow}` }),
      );
      const first = yield* start;
      yield* pass(2);
      yield* first.stop;
      for (const { id } of old) yield* changeRun(id, { attempt: 2, status: "failure" });
      yield* TestClock.adjust("5 hours");
      const second = yield* start;
      yield* pass(6);
      assert.sameMembers(
        runIds(yield* second.snapshot),
        old.map(({ id }) => id),
      );
      yield* second.stop;
    }),
  ),
);

it.effect("clears a failure when its re-run passes, however old the run is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { addRun, changeRun, pass, start } = yield* makeHarness;
      const { snapshot } = yield* start;
      yield* pass(2);
      const broken = yield* addRun("failure");
      yield* pass(4);
      // Newer runs move the list on, past the broken one.
      yield* pass(20);
      yield* addRun("success", { workflowId: "8" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* snapshot), [broken.id]);
      yield* changeRun(broken.id, { attempt: 2, status: "running" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* snapshot), [broken.id]);
      yield* changeRun(broken.id, { attempt: 2, status: "success" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* snapshot), []);
    }),
  ),
);

it.effect("takes an old run's failed re-run for what it is: older than the pass after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { phone, addRun, changeRun, pass, start } = yield* makeHarness;
      const old = yield* addRun("cancelled", { agoMinutes: 3 * 24 * 60 });
      yield* addRun("success", { agoMinutes: 2 * 24 * 60 });
      const alone = yield* addRun("cancelled", { agoMinutes: 3 * 24 * 60, workflowId: "8" });
      // Broken before the first look, in a way it couldn't see. Checking the
      // same workflow's other stream brings it up, and it is still no news.
      yield* addRun("timed-out", {
        agoMinutes: 30 * 60,
        workflowId: "8",
        title: "Desktop Release stable",
        updatedAt: new Date(START - 60 * 60_000).toISOString(),
      });
      const { snapshot } = yield* start;
      yield* pass(5);
      yield* changeRun(old.id, { attempt: 2, status: "failure" });
      yield* changeRun(alone.id, { attempt: 2, status: "failure" });
      yield* pass(4);
      assert.deepStrictEqual(runIds(yield* snapshot), [alone.id]);
      assert.strictEqual(phone.sent.length, 1);
    }),
  ),
);

it.effect(
  "a credential change hides what is stored until access is read again, then sends it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { host, phone, addRun, pass, start } = yield* makeHarness;
        phone.answers.set("phone-1", "retry");
        const { alerts, snapshot } = yield* start;
        yield* pass(2);
        const broken = yield* addRun("failure");
        yield* pass(4);
        assert.isAbove(phone.sent.length, 0);

        host.accessError = "failed";
        phone.answers.set("phone-1", "delivered");
        phone.sent.length = 0;
        yield* alerts.invalidateAuthCaches;
        assert.deepStrictEqual((yield* snapshot).failures, []);
        yield* pass(5);
        assert.deepStrictEqual((yield* snapshot).failures, []);
        assert.strictEqual(phone.sent.length, 0);

        host.accessError = null;
        yield* pass(20);
        assert.deepStrictEqual(runIds(yield* snapshot), [broken.id]);
        assert.deepStrictEqual(
          phone.sent.map(({ notice }) => notice.alertId),
          [`github.com/owner/repo/${broken.id}/1`],
        );
      }),
    ),
);

it.effect("an account that can't see a repository never sees or sends its failures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, phone, addRun, pass, start } = yield* makeHarness;
      phone.answers.set("phone-1", "retry");
      const first = yield* start;
      const changedAt = "2026-12-23T11:00:00.000Z";
      yield* first.alerts.updateAlerts({
        watch: { host: "github.com", repository: "owner/repo", enabled: true, changedAt },
      });
      yield* pass(2);
      yield* addRun("failure");
      yield* pass(4);
      assert.strictEqual((yield* first.snapshot).failures.length, 1);
      yield* first.stop;

      // Switched while the server was off.
      host.accessError = "not-found";
      phone.sent.length = 0;
      const second = yield* start;
      const seen: CiAlertsSnapshot[] = [];
      yield* second.alerts.snapshots({}).pipe(
        Stream.runForEach((snapshot) => Effect.sync(() => seen.push(snapshot))),
        Effect.forkScoped,
      );
      yield* pass(5);
      assert.isAbove(seen.length, 0);
      assert.isTrue(seen.every(({ failures }) => failures.length === 0));
      assert.strictEqual(phone.sent.length, 0);
      yield* second.stop;

      // It is gone for good, and the user's switch is not.
      host.accessError = null;
      host.broken.add("owner/repo");
      const third = yield* start;
      yield* pass(5);
      assert.deepStrictEqual(yield* third.snapshot, {
        repositories: [{ host: "github.com", repository: "owner/repo", enabled: true, changedAt }],
        failures: [],
      });
      assert.strictEqual(phone.sent.length, 0);

      // Access that ends between two looks is found by the look itself.
      host.broken.clear();
      yield* pass(4);
      assert.strictEqual((yield* third.snapshot).failures.length, 1);
      host.refused.add("owner/repo");
      yield* pass(4);
      assert.deepStrictEqual((yield* third.snapshot).failures, []);
      yield* third.stop;
    }),
  ),
);

it.effect("a read in flight when a credential changes is not kept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, phone, addRun, pass, start } = yield* makeHarness;
      const { alerts, snapshot } = yield* start;
      yield* pass(2);
      yield* addRun("failure");
      host.duringLook = Effect.suspend(() => {
        host.duringLook = Effect.void;
        // Nothing the new account reads can tidy up after it.
        host.broken.add("owner/repo");
        return alerts.invalidateAuthCaches;
      });
      yield* pass(4);
      assert.deepStrictEqual((yield* snapshot).failures, []);
      assert.strictEqual(phone.sent.length, 0);
    }),
  ),
);

it.effect("watches only where the account administers, until the user says otherwise", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, phone, addRun, pass, start } = yield* makeHarness;
      host.admin = false;
      const { alerts, snapshot } = yield* start;
      yield* pass(2);
      yield* addRun("failure");
      yield* pass(4);
      assert.strictEqual(host.requests, 0);
      assert.deepStrictEqual((yield* snapshot).failures, []);

      const watch = (enabled: boolean, changedAt: string) =>
        alerts.updateAlerts({
          watch: { host: "github.com", repository: "Owner/Repo", enabled, changedAt },
        });
      yield* watch(true, "2026-12-23T12:05:00.000Z");
      yield* pass(2);
      // Already broken when it was switched on.
      assert.strictEqual((yield* snapshot).failures.length, 1);
      assert.strictEqual(phone.sent.length, 0);

      yield* watch(false, "2026-12-23T12:04:00.000Z");
      assert.isTrue((yield* snapshot).repositories[0]?.enabled);
      const off = yield* watch(false, "2026-12-23T12:06:00.000Z");
      assert.deepStrictEqual(off, {
        repositories: [
          {
            host: "github.com",
            repository: "owner/repo",
            enabled: false,
            changedAt: "2026-12-23T12:06:00.000Z",
          },
        ],
        failures: [],
      });
    }),
  ),
);

it.effect(
  "a failure the user has seen is not sent any more, and one of a removed project hides",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { host, phone, addRun, pass, start } = yield* makeHarness;
        phone.answers.set("phone-1", "retry");
        const { alerts, snapshot } = yield* start;
        yield* pass(2);
        const { id } = yield* addRun("failure");
        yield* pass(4);
        const updated = yield* alerts.updateAlerts({
          seen: [`github.com/owner/repo/${id}/1`, "unknown"],
        });
        assert.isTrue(updated.failures[0]?.seen);
        phone.sent.length = 0;
        yield* pass(10);
        assert.strictEqual(phone.sent.length, 0);

        host.repositories = [];
        yield* pass(4);
        assert.deepStrictEqual(yield* snapshot, { repositories: [], failures: [] });
      }),
    ),
);

it.effect("one repository's error stops neither the others nor its own catching up", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, addRun, pass, start } = yield* makeHarness;
      host.repositories = [repositoryNamed("owner/repo"), repositoryNamed("owner/other")];
      const { snapshot } = yield* start;
      yield* pass(2);
      host.broken.add("owner/repo");
      const missed = yield* addRun("failure");
      const other = yield* addRun("failure", { in: "owner/other" });
      yield* pass(60);
      assert.deepStrictEqual(runIds(yield* snapshot), [other.id]);
      host.broken.clear();
      yield* pass(4);
      assert.sameMembers(runIds(yield* snapshot), [missed.id, other.id]);
    }),
  ),
);

it.effect("asks the host nothing while requests are held back, or with nobody to tell", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, phone, addRun, pass, start } = yield* makeHarness;
      yield* start;
      yield* pass(2);
      yield* addRun("failure");
      host.holdingBack = true;
      const before = host.requests;
      yield* pass(10);
      assert.strictEqual(host.requests, before);

      host.holdingBack = false;
      phone.answers.clear();
      yield* pass(10);
      assert.strictEqual(host.requests, before);

      phone.answers.set("phone-1", "delivered");
      yield* pass(4);
      assert.isAbove(host.requests, before);
      assert.strictEqual(phone.sent.length, 1);
    }),
  ),
);

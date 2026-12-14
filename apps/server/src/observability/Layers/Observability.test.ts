import { assert, describe, it } from "@effect/vitest";
import type { EffectTraceRecord } from "@threadlines/shared/observability";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { shouldRecordServerLocalTrace } from "./Observability.ts";

const span = (
  index: number,
  events: EffectTraceRecord["events"] = [],
  name = "handleSdkMessage",
  attributes: EffectTraceRecord["attributes"] = {},
): EffectTraceRecord => ({
  type: "effect-span",
  name,
  kind: "internal",
  traceId: "trace",
  spanId: `span-${index}`,
  sampled: true,
  startTimeUnixNano: "0",
  endTimeUnixNano: "1000",
  durationMs: 0.4,
  attributes,
  events,
  links: [],
  exit: { _tag: "Success" },
});

describe("shouldRecordServerLocalTrace", () => {
  it("writes few of the spans a streamed message opens, but every one carrying a log line", () => {
    for (const spanName of [
      "handleSdkMessage",
      "emitPartialFileChangeProgress",
      "handleSubagentForwardedMessage",
    ]) {
      const quiet = Array.from({ length: 1_000 }, (_, index) => span(index, [], spanName));
      const kept = quiet.filter(shouldRecordServerLocalTrace).length;
      assert.isAbove(kept, 0, spanName);
      assert.isBelow(kept, 50, spanName);

      const logged = Array.from({ length: 1_000 }, (_, index) =>
        span(
          index,
          [
            {
              name: "claude.api-retry.first-attempt",
              timeUnixNano: "500",
              attributes: { "effect.logLevel": "INFO" },
            },
          ],
          spanName,
        ),
      );
      assert.strictEqual(logged.filter(shouldRecordServerLocalTrace).length, 1_000, spanName);
    }
  });

  it.effect("writes few of the spans our SQLite client opens for statements and transactions", () =>
    Effect.gen(function* () {
      const opened: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const native = new Tracer.NativeSpan(options);
          opened.push(native);
          return native;
        },
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(sql`SELECT 1`).pipe(Effect.withTracer(tracer));
      // The transaction, its statement, and its BEGIN and COMMIT.
      assert.isAtLeast(opened.length, 4);

      for (const native of opened) {
        const attributes = Object.fromEntries(native.attributes);
        const records = Array.from({ length: 1_000 }, (_, index) =>
          span(index, [], native.name, attributes),
        );
        assert.isBelow(records.filter(shouldRecordServerLocalTrace).length, 50, native.name);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it("samples quiet high-volume projection and process spans while preserving slow, failed, and logged ones", () => {
    for (const spanName of [
      "applyAllProjectorsForEvent",
      "orchestration.command.thread.activity.append",
      "processDomainEvent",
      "processRunner.collectText",
      "processRunner.runProcessCore",
      "runGitCommand",
      "VcsProcess.run",
      "RepositoryIdentityResolver.resolve",
      "VcsDriverRegistry.detect",
    ]) {
      const quiet = Array.from({ length: 1_000 }, (_, index) => span(index, [], spanName));
      const kept = quiet.filter(shouldRecordServerLocalTrace).length;
      assert.isAbove(kept, 0, spanName);
      assert.isBelow(kept, 100, spanName);

      const logged = Array.from({ length: 200 }, (_, index) =>
        span(
          index,
          [
            {
              name: "diagnostic.event",
              timeUnixNano: "500",
              attributes: { "effect.logLevel": "INFO" },
            },
          ],
          spanName,
        ),
      );
      assert.strictEqual(logged.filter(shouldRecordServerLocalTrace).length, 200, spanName);

      const slow: EffectTraceRecord = { ...span(0, [], spanName), durationMs: 1_000 };
      assert.isTrue(shouldRecordServerLocalTrace(slow), spanName);

      const failed: EffectTraceRecord = {
        ...span(1, [], spanName),
        exit: { _tag: "Failure", cause: "boom" },
      };
      assert.isTrue(shouldRecordServerLocalTrace(failed), spanName);
    }
  });
});

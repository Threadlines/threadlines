import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MuseHostError, museMethodUnavailable, type MuseHost } from "./MuseHost.ts";
import { MuseSessionResult } from "./MuseProtocol.ts";

const decodeChild = Schema.decodeUnknownOption(MuseSessionResult);
const decodePage = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    sourceInstanceId: Schema.String,
    candidates: Schema.Array(
      Schema.Struct({ selection: Schema.String, unitId: Schema.String, capability: Schema.String }),
    ),
    nextCursor: Schema.NullOr(Schema.String),
  }),
);

const decodeRead = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    sourceInstanceId: Schema.String,
    attempt: Schema.Struct({
      commandId: Schema.String,
      childSessionId: Schema.String,
      sourceInstanceId: Schema.String,
      publicationCommandId: Schema.String,
      phase: Schema.String,
      publicationState: Schema.String,
    }),
  }),
);

const failure = (detail: string) => new MuseHostError({ operation: "session/rewind", detail });

/** Keep background work. A rewind publishes a child and leaves the source intact. */
export const rewindMuse = (
  host: MuseHost,
  sessionId: string,
  numTurns: number,
  knownTurns: readonly { id: string }[],
  resumeOptions: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    if (!host.initialize.experimentalApi) return undefined;
    let cursor: string | undefined;
    let sourceInstanceId: string | undefined;
    let selection: string | undefined;
    let seen = 0;
    while (seen < numTurns) {
      const raw = yield* host.request("session/rewindPoints", {
        sessionId,
        limit: Math.min(200, numTurns - seen),
        ...(cursor ? { cursor } : {}),
      });
      const page = Option.getOrUndefined(decodePage(raw));
      if (
        !page ||
        page.sessionId !== sessionId ||
        !page.candidates.length ||
        (sourceInstanceId && sourceInstanceId !== page.sourceInstanceId)
      )
        return undefined;
      sourceInstanceId = page.sourceInstanceId;
      for (const point of page.candidates) {
        // A steering input or an autonomous turn can break the one-to-one mapping.
        const known = knownTurns.at(-1 - seen);
        if (known && known.id !== point.unitId) return undefined;
        if (++seen === numTurns) {
          if (point.capability !== "exact") return undefined;
          selection = point.selection;
          break;
        }
      }
      if (!page.nextCursor || cursor === page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (!selection || !sourceInstanceId) return undefined;
    const attemptId = host.mintCommandId();
    const childSessionId = host.mintCommandId();
    const publicationCommandId = host.mintCommandId();
    const ack = yield* host.command(
      "session/rewind",
      {
        sessionId,
        sourceInstanceId,
        selection,
        childSessionId,
        publicationCommandId,
        backgroundTasks: "keep",
      },
      { commandId: attemptId },
    );
    if (ack.status !== "accepted" || ack.commandId !== attemptId)
      return yield* failure("Muse Code did not accept the rewind.");
    const ready = yield* Effect.gen(function* () {
      while (true) {
        const read = Option.getOrUndefined(
          decodeRead(yield* host.request("session/rewindRead", { sessionId, attemptId })),
        );
        const attempt = read?.attempt;
        if (
          !attempt ||
          read?.sessionId !== sessionId ||
          read.sourceInstanceId !== sourceInstanceId ||
          attempt.sourceInstanceId !== sourceInstanceId ||
          attempt.commandId !== attemptId ||
          attempt.childSessionId !== childSessionId ||
          attempt.publicationCommandId !== publicationCommandId
        )
          return yield* failure("Muse Code returned a different rewind attempt.");
        if (attempt.phase === "ready" && attempt.publicationState === "published") return true;
        if (!["preparing", "closingSource", "stopping"].includes(attempt.phase))
          return yield* failure("Muse Code could not publish the rewound conversation.");
        yield* Effect.sleep(Duration.millis(100));
      }
    }).pipe(Effect.timeoutOption(Duration.seconds(30)));
    if (Option.isNone(ready)) return yield* failure("Muse Code did not finish rewinding in time.");
    const raw = yield* host.command("session/rewindAttach", {
      sessionId,
      attemptId,
      ...resumeOptions,
    });
    const result = Option.getOrUndefined(decodeChild(raw));
    if (!result || result.session.sessionId !== childSessionId)
      return yield* failure("Muse Code did not attach the expected conversation.");
    return result;
  }).pipe(Effect.catchIf(museMethodUnavailable, () => Effect.succeed(undefined)));

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as AcpSchema from "./schema.ts";
import { CLIENT_METHODS } from "./_generated/meta.gen.ts";
import * as AcpError from "./errors.ts";
const isAcpError = Schema.is(AcpError.AcpError);
const isAcpRequestError = Schema.is(AcpError.AcpRequestError);

export interface AcpProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

const LEGACY_ELICITATION_COMPLETE_METHOD = "session/elicitation/complete" as const;
/** How either side withdraws a request it made. */
const CANCEL_REQUEST_METHOD = "$/cancel_request" as const;
const isCancelRequest = Schema.is(AcpSchema.CancelRequestNotification);

export type AcpIncomingNotification =
  | {
      readonly _tag: "SessionUpdate";
      readonly method: typeof CLIENT_METHODS.session_update;
      readonly params: AcpSchema.SessionNotification;
    }
  | {
      readonly _tag: "QuotaStatusUpdate";
      readonly method: typeof CLIENT_METHODS.quota_status_update;
      readonly params: AcpSchema.QuotaStatusUpdateNotification;
    }
  | {
      readonly _tag: "ElicitationComplete";
      readonly method:
        | typeof CLIENT_METHODS.elicitation_complete
        | typeof LEGACY_ELICITATION_COMPLETE_METHOD;
      readonly params: AcpSchema.CompleteElicitationNotification;
    }
  | {
      readonly _tag: "ExtNotification";
      readonly method: string;
      readonly params: unknown;
    };

export interface AcpPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly terminationError?: Effect.Effect<AcpError.AcpError>;
  readonly serverRequestMethods: ReadonlySet<string>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocolLogEvent) => Effect.Effect<void, never>;
  /**
   * Buffer incoming notifications in `incoming`. Set to `false` when using
   * `onNotification` without reading `incoming`, so deltas do not accumulate
   * in memory for the session lifetime. Defaults to `true`.
   */
  readonly bufferNotifications?: boolean;
  readonly onNotification?: (
    notification: AcpIncomingNotification,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  readonly onExtRequest?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, AcpError.AcpError, never>;
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void, never, never>;
}

export interface AcpPatchedProtocol {
  readonly clientProtocol: RpcClient.Protocol["Service"];
  readonly serverProtocol: RpcServer.Protocol["Service"];
  readonly incoming: Stream.Stream<AcpIncomingNotification>;
  readonly request: (method: string, payload: unknown) => Effect.Effect<unknown, AcpError.AcpError>;
  /**
   * Sends a request and returns once the agent's stdin took it (frames go
   * out in the order they were sent). A request that can't be written
   * fails here, and `onAnswer` never runs. Its answer goes to `onAnswer`,
   * which runs on the reader as the response is read, before any message
   * that follows it is handled (notifications run there too), so the answer
   * keeps its place among them. If the connection ends first, `onAnswer`
   * gets that failure.
   */
  readonly requestInOrder: (
    method: string,
    payload: unknown,
    onAnswer: (answer: Exit.Exit<unknown, AcpError.AcpError>) => Effect.Effect<void>,
  ) => Effect.Effect<void, AcpError.AcpError>;
  readonly notify: (method: string, payload: unknown) => Effect.Effect<void, AcpError.AcpError>;
}

const decodeSessionUpdate = Schema.decodeUnknownEffect(AcpSchema.SessionNotification);
/**
 * `session_rewound` left ACP v1 in schema-v1.39.0. An agent built on 1.38 may
 * still send it, and an update that fails to decode ends the connection.
 */
const isRetiredSessionUpdate = Schema.is(
  Schema.Struct({ update: Schema.Struct({ sessionUpdate: Schema.Literal("session_rewound") }) }),
);
const decodeQuotaStatusUpdate = Schema.decodeUnknownEffect(AcpSchema.QuotaStatusUpdateNotification);
const decodeElicitationComplete = Schema.decodeUnknownEffect(
  AcpSchema.CompleteElicitationNotification,
);
const parserFactory = RpcSerialization.ndJsonRpc();
const textDecoder = new TextDecoder();
/** An outgoing JSON-RPC notification: no `id`, so no peer takes it for a request. */
const encodeJsonRpcNotification = Schema.encodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      method: Schema.String,
      params: Schema.Unknown,
    }),
  ),
);

export const makeAcpPatchedProtocol = Effect.fn("makeAcpPatchedProtocol")(function* (
  options: AcpPatchedProtocolOptions,
): Effect.fn.Return<AcpPatchedProtocol, never, Scope.Scope> {
  const parser = parserFactory.makeUnsafe();
  const protocolScope = yield* Scope.Scope;
  const serverQueue = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const clientQueue = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const notificationQueue = yield* Queue.unbounded<AcpIncomingNotification>();
  const disconnects = yield* Queue.unbounded<number>();
  const outgoing = yield* Queue.unbounded<OutgoingFrame, Cause.Done<void>>();
  const nextRequestId = yield* Ref.make(1);
  const terminationHandled = yield* Ref.make(false);
  const extPending = yield* Ref.make(
    new Map<string | number, Deferred.Deferred<unknown, AcpError.AcpError>>(),
  );
  /** `requestInOrder`'s requests, answered on the reader. */
  const orderedPending = yield* Ref.make(
    new Map<
      string | number,
      (answer: Exit.Exit<unknown, AcpError.AcpError>) => Effect.Effect<void>
    >(),
  );
  const takeOrderedPending = (requestId: string | number) =>
    Ref.modify(orderedPending, (pending) => {
      const onAnswer = pending.get(requestId);
      if (onAnswer === undefined) return [undefined, pending] as const;
      const next = new Map(pending);
      next.delete(requestId);
      return [onAnswer, next] as const;
    });

  // The frame the writer holds and has not seen taken by the agent's stdin,
  // and, once the pipe to the agent is gone either way, why nothing more
  // can be sent.
  let handedOver: OutgoingFrame | undefined;
  let pipeDown: AcpError.AcpError | undefined;
  /**
   * Fails every frame the agent's stdin has not taken, with the in-order
   * requests they carried: a request never written was never sent, so it is
   * never answered either (its `onAnswer` hears nothing).
   */
  const failUnwrittenFrames = (error: AcpError.AcpError) =>
    Effect.gen(function* () {
      pipeDown ??= error;
      const unwritten = [
        ...(handedOver === undefined ? [] : [handedOver]),
        ...(yield* Queue.clear(outgoing).pipe(Effect.orElseSucceed(() => []))),
      ];
      handedOver = undefined;
      for (const frame of unwritten) {
        if (frame.requestId !== undefined) yield* takeOrderedPending(frame.requestId);
        if (frame.written !== undefined) yield* Deferred.fail(frame.written, error);
      }
    });

  /**
   * The agent's requests still being answered: an extension request with the
   * fiber that answers it, or `"rpc"` for one the RPC server runs. An agent
   * withdraws one with `$/cancel_request` (fx does when a question goes
   * unanswered). Whoever takes a request out of here answers it, so it gets
   * one answer even when it is withdrawn as its answer is on the way.
   */
  interface AnsweringExtRequest {
    fiber: Fiber.Fiber<void, AcpError.AcpError> | undefined;
  }
  const answering = new Map<string | number, AnsweringExtRequest | "rpc">();
  const withdrawn = new Set<string | number>();
  const withdrawRequest = (requestId: string | number) =>
    Effect.suspend((): Effect.Effect<void> => {
      const running = answering.get(requestId);
      if (running === undefined || withdrawn.has(requestId)) return Effect.void;
      if (running === "rpc") {
        withdrawn.add(requestId);
        return Queue.offer(serverQueue, { _tag: "Interrupt", requestId }).pipe(Effect.asVoid);
      }
      answering.delete(requestId);
      return respondWithError(requestId, AcpError.AcpRequestError.requestCancelled()).pipe(
        Effect.ignore,
        Effect.andThen(running.fiber ? Fiber.interrupt(running.fiber) : Effect.void),
        Effect.forkIn(protocolScope),
        Effect.asVoid,
      );
    });

  const logIncoming = options.logIncoming === true;
  const logOutgoing = options.logOutgoing === true;
  const bufferNotifications = options.bufferNotifications !== false;

  const logProtocol = (event: AcpProtocolLogEvent) => {
    if (event.direction === "incoming" && !logIncoming) return Effect.void;
    if (event.direction === "outgoing" && !logOutgoing) return Effect.void;
    return (
      options.logger?.(event) ??
      Effect.logDebug("ACP protocol event").pipe(Effect.annotateLogs({ event }))
    );
  };

  const offerOutgoing = Effect.fn("offerOutgoing")(function* (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
    written?: Deferred.Deferred<void, AcpError.AcpError>,
    requestId?: string | number,
    registerPending?: Effect.Effect<void>,
  ) {
    // The RPC client's own control messages (an interrupted request, a stream
    // ack) would go out as `@effect/rpc/*` methods no ACP agent knows.
    if (message._tag === "Interrupt" || message._tag === "Ack") return;

    const encoded = yield* Effect.try({
      try: () => parser.encode(message),
      catch: (cause) =>
        new AcpError.AcpProtocolParseError({
          detail: "Failed to encode ACP message",
          cause,
        }),
    });

    if (encoded) {
      // Register the answer handler and enqueue the frame FIRST so bytes hit
      // the child stdin immediately without waiting on outgoing protocol logging.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          // Nothing queues behind a pipe that is gone: it would wait forever.
          if (pipeDown !== undefined) return yield* Effect.fail(pipeDown);
          if (registerPending !== undefined) yield* registerPending;
          yield* Queue.offer(outgoing, { data: encoded, written, requestId }).pipe(Effect.asVoid);
        }),
      );
      if (logOutgoing) {
        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: typeof encoded === "string" ? encoded : textDecoder.decode(encoded),
        });
      }
    } else {
      if (logOutgoing) {
        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
      }
      if (written !== undefined) {
        yield* Deferred.succeed(written, undefined);
      }
    }
  });

  const resolveExtPending = (
    requestId: string | number,
    onFound: (deferred: Deferred.Deferred<unknown, AcpError.AcpError>) => Effect.Effect<void>,
  ) =>
    Ref.modify(extPending, (pending) => {
      const deferred = pending.get(requestId);
      if (!deferred) {
        return [Effect.void, pending] as const;
      }
      const next = new Map(pending);
      next.delete(requestId);
      return [onFound(deferred), next] as const;
    }).pipe(Effect.flatten);

  const removeExtPending = (requestId: string | number) =>
    Ref.update(extPending, (pending) => {
      if (!pending.has(requestId)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(requestId);
      return next;
    });

  const completeExtPendingFailure = (requestId: string | number, error: AcpError.AcpError) =>
    resolveExtPending(requestId, (deferred) => Deferred.fail(deferred, error));

  const completeExtPendingSuccess = (requestId: string | number, value: unknown) =>
    resolveExtPending(requestId, (deferred) => Deferred.succeed(deferred, value));

  const failAllExtPending = (error: AcpError.AcpError): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pending = yield* Ref.getAndSet(extPending, new Map<string | number, never>());
      for (const deferred of pending.values()) yield* Deferred.fail(deferred, error);
      const ordered = yield* Ref.getAndSet(orderedPending, new Map<string | number, never>());
      for (const onAnswer of ordered.values()) yield* onAnswer(Exit.fail(error));
    });

  const dispatchNotification = (notification: AcpIncomingNotification) => {
    const notify = options.onNotification
      ? options.onNotification(notification).pipe(Effect.catch(() => Effect.void))
      : Effect.void;
    return bufferNotifications
      ? Queue.offer(notificationQueue, notification).pipe(Effect.andThen(notify), Effect.asVoid)
      : notify;
  };

  const emitClientProtocolError = (error: AcpError.AcpError) =>
    Queue.offer(clientQueue, {
      _tag: "ClientProtocolError",
      error: new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: error.message,
          cause: error,
        }),
      }),
    }).pipe(Effect.asVoid);

  const handleTermination = (classify: () => Effect.Effect<AcpError.AcpError | undefined>) =>
    Ref.modify(terminationHandled, (handled) => {
      if (handled) {
        return [Effect.void, true] as const;
      }
      return [
        Effect.gen(function* () {
          yield* Queue.offer(disconnects, 0);
          const error = yield* classify();
          if (!error) {
            return;
          }
          // The agent can answer nothing more: what its stdin has not taken
          // was never sent, and is not reported as answered.
          yield* failUnwrittenFrames(error);
          yield* failAllExtPending(error);
          yield* emitClientProtocolError(error);
          if (options.onTermination) {
            yield* options.onTermination(error);
          }
        }),
        true,
      ] as const;
    }).pipe(Effect.flatten);

  const respondWithSuccess = (requestId: string | number, value: unknown) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Success",
        value,
      },
    });

  const respondWithError = (requestId: string | number, error: AcpError.AcpRequestError) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: error.toProtocolError(),
          },
        ],
      },
    });

  const handleExtRequest = (message: RpcMessage.RequestEncoded, request: AnsweringExtRequest) => {
    const answer = (send: () => Effect.Effect<void, AcpError.AcpError>) =>
      Effect.suspend(() => {
        if (answering.get(message.id) !== request) return Effect.void;
        answering.delete(message.id);
        return send();
      });
    if (!options.onExtRequest) {
      return answer(() =>
        respondWithError(message.id, AcpError.AcpRequestError.methodNotFound(message.tag)),
      );
    }
    return options.onExtRequest(message.tag, message.payload).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          answer(() => respondWithError(message.id, normalizeToRequestError(error))),
        onSuccess: (value) => answer(() => respondWithSuccess(message.id, value)),
      }),
    );
  };

  const handleRequestEncoded = (message: RpcMessage.RequestEncoded) => {
    if (message.id === "") {
      if (message.tag === CLIENT_METHODS.session_update) {
        if (isRetiredSessionUpdate(message.payload)) return Effect.void;
        return decodeSessionUpdate(message.payload).pipe(
          Effect.map(
            (params) =>
              ({
                _tag: "SessionUpdate",
                method: CLIENT_METHODS.session_update,
                params,
              }) satisfies AcpIncomingNotification,
          ),
          Effect.mapError(
            (cause) =>
              new AcpError.AcpProtocolParseError({
                detail: `Invalid ${CLIENT_METHODS.session_update} notification payload`,
                cause,
              }),
          ),
          Effect.flatMap(dispatchNotification),
        );
      }
      if (message.tag === CLIENT_METHODS.quota_status_update) {
        return decodeQuotaStatusUpdate(message.payload).pipe(
          Effect.map(
            (params) =>
              ({
                _tag: "QuotaStatusUpdate",
                method: CLIENT_METHODS.quota_status_update,
                params,
              }) satisfies AcpIncomingNotification,
          ),
          Effect.mapError(
            (cause) =>
              new AcpError.AcpProtocolParseError({
                detail: `Invalid ${CLIENT_METHODS.quota_status_update} notification payload`,
                cause,
              }),
          ),
          Effect.flatMap(dispatchNotification),
        );
      }
      if (
        message.tag === CLIENT_METHODS.elicitation_complete ||
        message.tag === LEGACY_ELICITATION_COMPLETE_METHOD
      ) {
        const method = message.tag;
        return decodeElicitationComplete(message.payload).pipe(
          Effect.map(
            (params) =>
              ({
                _tag: "ElicitationComplete",
                method,
                params,
              }) satisfies AcpIncomingNotification,
          ),
          Effect.mapError(
            (cause) =>
              new AcpError.AcpProtocolParseError({
                detail: `Invalid ${method} notification payload`,
                cause,
              }),
          ),
          Effect.flatMap(dispatchNotification),
        );
      }
      if (message.tag === CANCEL_REQUEST_METHOD) {
        const requestId = isCancelRequest(message.payload) ? message.payload.requestId : null;
        return requestId === null ? Effect.void : withdrawRequest(requestId);
      }
      return dispatchNotification({
        _tag: "ExtNotification",
        method: message.tag,
        params: message.payload,
      });
    }

    if (!options.serverRequestMethods.has(message.tag)) {
      // A handler can wait on a person (a question card), so it runs beside
      // the reader: every later message, including the answer to our own
      // requests, must not wait for it. It ends with the protocol's scope.
      const request: AnsweringExtRequest = { fiber: undefined };
      answering.set(message.id, request);
      return handleExtRequest(message, request).pipe(
        Effect.catch(() => respondWithError(message.id, AcpError.AcpRequestError.internalError())),
        Effect.forkIn(protocolScope),
        Effect.map((fiber) => {
          request.fiber = fiber;
        }),
      );
    }

    answering.set(message.id, "rpc");
    return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
  };

  const handleExitEncoded = (received: RpcMessage.ResponseExitEncoded): Effect.Effect<void> => {
    const message = asRequestFailure(received);
    return takeOrderedPending(message.requestId).pipe(
      Effect.flatMap((onAnswer) =>
        onAnswer === undefined ? routeExit(message) : onAnswer(responseExit(message)),
      ),
    );
  };

  const routeExit = (message: RpcMessage.ResponseExitEncoded): Effect.Effect<void> =>
    Ref.get(extPending).pipe(
      Effect.flatMap((pending) => {
        if (!pending.has(message.requestId)) {
          return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
        }
        if (message.exit._tag === "Success") {
          return completeExtPendingSuccess(message.requestId, message.exit.value);
        }
        const failure = message.exit.cause.find((entry) => entry._tag === "Fail");
        if (failure && isProtocolError(failure.error)) {
          return completeExtPendingFailure(
            message.requestId,
            AcpError.AcpRequestError.fromProtocolError(failure.error),
          );
        }
        return completeExtPendingFailure(
          message.requestId,
          AcpError.AcpRequestError.internalError("Extension request failed"),
        );
      }),
    );

  const routeDecodedMessage = (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ): Effect.Effect<void, AcpError.AcpError> => {
    switch (message._tag) {
      case "Request":
        return handleRequestEncoded(message);
      case "Exit":
        return handleExitEncoded(message);
      case "Chunk":
        return Ref.get(extPending).pipe(
          Effect.flatMap((pending) =>
            pending.has(message.requestId)
              ? completeExtPendingFailure(
                  message.requestId,
                  AcpError.AcpRequestError.internalError(
                    "Streaming extension responses are not supported",
                  ),
                )
              : Queue.offer(clientQueue, message).pipe(Effect.asVoid),
          ),
        );
      case "Defect":
      case "ClientProtocolError":
      case "Pong":
        return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
      case "Ack":
      case "Interrupt":
      case "Ping":
      case "Eof":
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
    }
  };

  yield* options.stdio.stdin.pipe(
    Stream.runForEach((data) => {
      const decode = Effect.try({
        try: () =>
          parser.decode(data) as ReadonlyArray<
            RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded
          >,
        catch: (cause) =>
          new AcpError.AcpProtocolParseError({
            detail: "Failed to decode ACP wire message",
            cause,
          }),
      });
      // Decode and route messages immediately so streamed tokens reach the UI
      // before incoming protocol logging/scrubbing runs.
      const routed = decode.pipe(
        Effect.tapErrorTag("AcpProtocolParseError", (error) =>
          logIncoming
            ? logProtocol({
                direction: "incoming",
                stage: "raw",
                payload: typeof data === "string" ? data : textDecoder.decode(data),
              }).pipe(
                Effect.andThen(
                  logProtocol({
                    direction: "incoming",
                    stage: "decode_failed",
                    payload: {
                      detail: error.detail,
                      cause: error.cause,
                    },
                  }),
                ),
              )
            : Effect.void,
        ),
        Effect.flatMap((messages) =>
          Effect.forEach(messages, routeDecodedMessage, {
            discard: true,
          }).pipe(
            Effect.andThen(
              logIncoming
                ? logProtocol({
                    direction: "incoming",
                    stage: "raw",
                    payload: typeof data === "string" ? data : textDecoder.decode(data),
                  }).pipe(
                    Effect.andThen(
                      messages.length === 0
                        ? Effect.void
                        : logProtocol({
                            direction: "incoming",
                            stage: "decoded",
                            payload: messages,
                          }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        ),
      );
      return routed;
    }),
    Effect.matchEffect({
      onFailure: (error) => {
        const normalized: AcpError.AcpError = isAcpError(error)
          ? error
          : new AcpError.AcpTransportError({
              detail: error instanceof Error ? error.message : String(error),
              cause: error,
            });
        return handleTermination(() => Effect.succeed(normalized));
      },
      onSuccess: () =>
        handleTermination(
          () =>
            options.terminationError ??
            Effect.succeed(
              new AcpError.AcpTransportError({
                detail: "ACP input stream ended",
                cause: new Error("ACP input stream ended"),
              }),
            ),
        ),
    }),
    Effect.forkScoped,
  );

  // The writer. The sink asks for the next frame only once `write()` took
  // the last one without an error it reports at once (a closed pipe makes
  // it return false, and the sink waits, then fails): that is when the last
  // frame counts as handed to the agent. When the writer stops, every frame
  // not handed over fails, and so does every request it carried: none is
  // left waiting on a write that can no longer happen.
  const nextFrame = Effect.gen(function* () {
    const last = handedOver;
    handedOver = undefined;
    if (last?.written !== undefined) yield* Deferred.succeed(last.written, undefined);
    const next = yield* Queue.take(outgoing);
    handedOver = next;
    return next.data;
  });
  const failUnwritten = (cause: Cause.Cause<unknown>) =>
    Effect.gen(function* () {
      const error = new AcpError.AcpTransportError({
        detail: "Failed to write to the ACP agent",
        cause: Cause.squash(cause),
      });
      yield* failUnwrittenFrames(error);
      // Requests written earlier can no longer be answered over this pipe.
      yield* failAllExtPending(error);
    });
  yield* Stream.fromEffectRepeat(nextFrame).pipe(
    Stream.run(options.stdio.stdout()),
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : failUnwritten(exit.cause))),
    Effect.forkScoped,
  );

  const clientProtocol = RpcClient.Protocol.of({
    run: (_clientId, f) =>
      Stream.fromQueue(clientQueue).pipe(
        Stream.runForEach((message) => f(message)),
        Effect.forever,
      ),
    send: (_clientId, request) => offerOutgoing(request).pipe(Effect.mapError(toRpcClientError)),
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
  });

  const serverProtocol = RpcServer.Protocol.of({
    run: (f) =>
      Stream.fromQueue(serverQueue).pipe(
        Stream.runForEach((message) => f(0, message)),
        Effect.forever,
      ),
    disconnects,
    send: (_clientId, response) => {
      if (response._tag !== "Exit") return offerOutgoing(response).pipe(Effect.orDie);
      answering.delete(response.requestId);
      return (
        withdrawn.delete(response.requestId)
          ? respondWithError(response.requestId, AcpError.AcpRequestError.requestCancelled())
          : offerOutgoing(response)
      ).pipe(Effect.orDie);
    },
    end: (_clientId) => Queue.end(outgoing),
    clientIds: Effect.succeed(new Set([0])),
    initialMessage: Effect.succeedNone,
    supportsAck: true,
    supportsTransferables: false,
    supportsSpanPropagation: true,
    supportsNotifications: true,
    codecFor: parserFactory.codecFor,
  });

  // Notifications are written directly: the RPC request encoder adds `"id":""`
  // and `headers`, and agents read that as a request for an unknown method
  // (Cursor and Grok answer `session/cancel` with -32601 and keep running).
  const sendNotification = Effect.fn("sendNotification")(function* (
    method: string,
    payload: unknown,
  ) {
    if (logOutgoing) {
      yield* logProtocol({
        direction: "outgoing",
        stage: "decoded",
        payload: { _tag: "Notification", tag: method, payload },
      });
    }
    const exit = encodeJsonRpcNotification({ jsonrpc: "2.0", method, params: payload });
    if (Exit.isFailure(exit)) {
      return yield* new AcpError.AcpProtocolParseError({
        detail: "Failed to encode ACP message",
        cause: Cause.squash(exit.cause),
      });
    }
    const encoded = `${exit.value}\n`;
    if (logOutgoing) {
      yield* logProtocol({ direction: "outgoing", stage: "raw", payload: encoded });
    }
    yield* Queue.offer(outgoing, { data: encoded }).pipe(Effect.asVoid);
  });

  const sendRequest = Effect.fn("sendRequest")(function* (method: string, payload: unknown) {
    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1] as const,
    );
    const deferred = yield* Deferred.make<unknown, AcpError.AcpError>();
    yield* Ref.update(extPending, (pending) => new Map(pending).set(requestId, deferred));
    yield* offerOutgoing({
      _tag: "Request",
      id: requestId,
      tag: method,
      payload,
      headers: [],
    }).pipe(
      Effect.catch((error) => removeExtPending(requestId).pipe(Effect.andThen(Effect.fail(error)))),
    );
    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() => removeExtPending(requestId)),
    );
  });

  const sendRequestInOrder = Effect.fn("sendRequestInOrder")(function* (
    method: string,
    payload: unknown,
    onAnswer: (answer: Exit.Exit<unknown, AcpError.AcpError>) => Effect.Effect<void>,
  ) {
    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1] as const,
    );
    const written = yield* Deferred.make<void, AcpError.AcpError>();
    // Returns once the agent's stdin took it; a request never written was
    // never sent, so it fails here and `onAnswer` hears nothing.
    yield* offerOutgoing(
      { _tag: "Request", id: requestId, tag: method, payload, headers: [] },
      written,
      requestId,
      Ref.update(orderedPending, (pending) => new Map(pending).set(requestId, onAnswer)),
    ).pipe(
      Effect.andThen(Deferred.await(written)),
      Effect.catch((error) =>
        takeOrderedPending(requestId).pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
  });

  return {
    clientProtocol,
    serverProtocol,
    get incoming() {
      return Stream.fromQueue(notificationQueue);
    },
    request: sendRequest,
    requestInOrder: sendRequestInOrder,
    notify: sendNotification,
  } satisfies AcpPatchedProtocol;
});

/**
 * An error answer as the RPC client should see it. The JSON-RPC parser takes
 * every error object that isn't in its own encoding for a defect, and a
 * defect keeps only its message. A peer that isn't built on this library
 * answers with exactly such an object: it is the failure of the request,
 * with the code callers tell failures apart by (`-32000`, sign in first).
 */
function asRequestFailure(message: RpcMessage.ResponseExitEncoded): RpcMessage.ResponseExitEncoded {
  if (message.exit._tag !== "Failure") return message;
  return {
    ...message,
    exit: {
      ...message.exit,
      cause: message.exit.cause.map((entry) =>
        entry._tag === "Die" && isProtocolError(entry.defect)
          ? {
              _tag: "Fail" as const,
              error: {
                code: entry.defect.code,
                message: entry.defect.message,
                ...(entry.defect.data !== undefined ? { data: entry.defect.data } : {}),
              },
            }
          : entry,
      ),
    },
  };
}

/** A frame on its way to the agent, and who hears once the agent's stdin took it. */
interface OutgoingFrame {
  readonly data: string | Uint8Array;
  readonly written?: Deferred.Deferred<void, AcpError.AcpError> | undefined;
  /** An in-order request's id: never written, it is never answered either. */
  readonly requestId?: string | number | undefined;
}

/** A response as its caller sees it: the value, or the request's failure. */
function responseExit(
  message: RpcMessage.ResponseExitEncoded,
): Exit.Exit<unknown, AcpError.AcpError> {
  if (message.exit._tag === "Success") return Exit.succeed(message.exit.value);
  const failure = message.exit.cause.find((entry) => entry._tag === "Fail");
  return Exit.fail(
    failure && isProtocolError(failure.error)
      ? AcpError.AcpRequestError.fromProtocolError(failure.error)
      : AcpError.AcpRequestError.internalError("Request failed"),
  );
}

function isProtocolError(
  value: unknown,
): value is { code: number; message: string; data?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "number" &&
    "message" in value &&
    typeof value.message === "string"
  );
}

function normalizeToRequestError(error: AcpError.AcpError): AcpError.AcpRequestError {
  return isAcpRequestError(error) ? error : AcpError.AcpRequestError.internalError(error.message);
}

function toRpcClientError(error: AcpError.AcpError): RpcClientError.RpcClientError {
  return new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: error.message,
      cause: error,
    }),
  });
}

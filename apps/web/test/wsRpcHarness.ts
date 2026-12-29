import { ORCHESTRATION_WS_METHODS, WS_METHODS, WsRpcGroup } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";

type RpcServerInstance = RpcServer.RpcServer<any>;

type BrowserWsClient = {
  send: (data: string) => void;
};

export type NormalizedWsRpcRequestBody = {
  _tag: string;
  [key: string]: unknown;
};

type UnaryResolverResult = unknown | Promise<unknown>;

interface BrowserWsRpcHarnessOptions {
  readonly resolveUnary?: (request: NormalizedWsRpcRequestBody) => UnaryResolverResult;
  readonly getInitialStreamValues?: (
    request: NormalizedWsRpcRequestBody,
  ) => ReadonlyArray<unknown> | undefined;
}

const STREAM_METHODS = new Set<string>([
  ORCHESTRATION_WS_METHODS.subscribeShell,
  ORCHESTRATION_WS_METHODS.subscribeChoiceDraft,
  ORCHESTRATION_WS_METHODS.subscribeThread,
  WS_METHODS.gitRunStackedAction,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.subscribeTerminalEvents,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeAuthAccess,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.presenceSuggestionRetry,
  WS_METHODS.checkReceiptsSubscribe,
  WS_METHODS.providerAuthSubscribe,
  WS_METHODS.dictationSubscribeStatus,
  WS_METHODS.scheduledTasksSubscribe,
  WS_METHODS.linksSubscribe,
  WS_METHODS.projectSetupsSubscribe,
  WS_METHODS.projectChecksTry,
  WS_METHODS.outsideAgentsSubscribe,
  WS_METHODS.subscribeDeviceState,
  WS_METHODS.deviceChannelOpen,
]);

const ALL_RPC_METHODS = Array.from(WsRpcGroup.requests.keys());

function normalizeRequest(tag: string, payload: unknown): NormalizedWsRpcRequestBody {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return {
      _tag: tag,
      ...(payload as Record<string, unknown>),
    };
  }
  return { _tag: tag, payload };
}

// An Effect answers as it is, so a resolver can fail a call the way a server
// does, with one of the contract's errors. It has to be one that needs no
// services.
const isAnswerEffect = (result: UnaryResolverResult): result is Effect.Effect<unknown, Error> =>
  Effect.isEffect(result);

function asEffect(result: UnaryResolverResult): Effect.Effect<unknown, Error> {
  if (isAnswerEffect(result)) {
    return result;
  }
  if (result instanceof Promise) {
    return Effect.promise(() => result);
  }
  return Effect.succeed(result);
}

/**
 * A failed call as the wire carries it: a list of reasons. The server hands
 * its exits over unencoded, and a client can't read the error from a Cause.
 */
function withEncodedFailure(response: unknown): unknown {
  const message = response as { readonly exit?: unknown };
  if (!Exit.isExit(message.exit) || !Exit.isFailure(message.exit)) return response;
  return { ...message, exit: { _tag: "Failure", cause: message.exit.cause.reasons } };
}

type StreamPubSubEntry = {
  readonly value: unknown;
  readonly match?: ((request: NormalizedWsRpcRequestBody) => boolean) | undefined;
};

export class BrowserWsRpcHarness {
  readonly requests: Array<NormalizedWsRpcRequestBody> = [];
  readonly activeStreams = new Set<NormalizedWsRpcRequestBody>();

  private readonly parser = RpcSerialization.json.makeUnsafe();
  private client: BrowserWsClient | null = null;
  private scope: Scope.Closeable | null = null;
  private serverReady: Promise<RpcServerInstance> | null = null;
  private resolveUnary: NonNullable<BrowserWsRpcHarnessOptions["resolveUnary"]> = () => ({});
  private getInitialStreamValues: NonNullable<
    BrowserWsRpcHarnessOptions["getInitialStreamValues"]
  > = () => [];
  private streamPubSubs = new Map<string, PubSub.PubSub<StreamPubSubEntry>>();

  async reset(options?: BrowserWsRpcHarnessOptions): Promise<void> {
    await this.disconnect();
    this.requests.length = 0;
    this.resolveUnary = options?.resolveUnary ?? (() => ({}));
    this.getInitialStreamValues = options?.getInitialStreamValues ?? (() => []);
    this.initializeStreamPubSubs();
  }

  connect(client: BrowserWsClient): void {
    if (this.scope) {
      void Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => undefined);
    }
    if (this.streamPubSubs.size === 0) {
      this.initializeStreamPubSubs();
    }
    this.client = client;
    this.scope = Effect.runSync(Scope.make());
    this.serverReady = Effect.runPromise(
      Scope.provide(this.scope)(
        RpcServer.makeNoSerialization(WsRpcGroup, this.makeServerOptions()),
      ).pipe(Effect.provide(this.makeLayer())),
    ) as Promise<RpcServerInstance>;
  }

  async disconnect(): Promise<void> {
    if (this.scope) {
      await Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => undefined);
      this.scope = null;
    }
    for (const pubsub of this.streamPubSubs.values()) {
      Effect.runSync(PubSub.shutdown(pubsub));
    }
    this.streamPubSubs.clear();
    this.serverReady = null;
    this.client = null;
  }

  private initializeStreamPubSubs(): void {
    this.streamPubSubs = new Map(
      Array.from(STREAM_METHODS, (method) => [
        method,
        Effect.runSync(PubSub.unbounded<StreamPubSubEntry>()),
      ]),
    );
  }

  async onMessage(rawData: string): Promise<void> {
    const server = await this.serverReady;
    if (!server) {
      return;
    }
    const messages = this.parser.decode(rawData);
    for (const message of messages) {
      if (message && typeof message === "object" && "_tag" in message && message._tag === "Ping") {
        const encoded = this.parser.encode(RpcMessage.constPong);
        if (typeof encoded === "string") {
          this.client?.send(encoded);
        }
        continue;
      }
      await Effect.runPromise(server.write(0, message as never));
    }
  }

  emitStreamValue(
    method: string,
    value: unknown,
    match?: (request: NormalizedWsRpcRequestBody) => boolean,
  ): void {
    const pubsub = this.streamPubSubs.get(method);
    if (!pubsub) {
      throw new Error(`No stream registered for ${method}`);
    }
    Effect.runSync(PubSub.publish(pubsub, { value, match }));
  }

  private makeLayer() {
    const handlers: Record<string, (payload: unknown) => unknown> = {};
    for (const method of ALL_RPC_METHODS) {
      handlers[method] = STREAM_METHODS.has(method)
        ? (payload) => this.handleStream(method, payload)
        : (payload) => this.handleUnary(method, payload);
    }
    return WsRpcGroup.toLayer(handlers as never);
  }

  private makeServerOptions() {
    return {
      onFromServer: (response: unknown) =>
        Effect.sync(() => {
          if (!this.client) {
            return;
          }
          const encoded = this.parser.encode(withEncodedFailure(response));
          if (typeof encoded === "string") {
            this.client.send(encoded);
          }
        }),
    };
  }

  private handleUnary(method: string, payload: unknown) {
    const request = normalizeRequest(method, payload);
    this.requests.push(request);
    return asEffect(this.resolveUnary(request));
  }

  private handleStream(method: string, payload: unknown) {
    const request = normalizeRequest(method, payload);
    this.requests.push(request);
    const pubsub = this.streamPubSubs.get(method);
    if (!pubsub) {
      throw new Error(`No stream registered for ${method}`);
    }
    const getInitialStreamValues = this.getInitialStreamValues;
    // Subscribe before reading initial values so an event emitted while the
    // initial snapshot is still in flight is queued strictly behind it.
    return Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(pubsub);
        const initial = getInitialStreamValues(request) ?? [];
        return Stream.fromIterable(initial).pipe(
          Stream.concat(
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((entry) => entry.match === undefined || entry.match(request)),
              Stream.map((entry) => entry.value),
            ),
          ),
        );
      }),
    ).pipe(
      Stream.onStart(Effect.sync(() => this.activeStreams.add(request))),
      Stream.ensuring(Effect.sync(() => this.activeStreams.delete(request))),
    );
  }
}

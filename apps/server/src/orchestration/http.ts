import {
  ClientOrchestrationCommand,
  OrchestrationDispatchCommandError,
  OrchestrationGetSnapshotError,
  type OrchestrationProjectCatalogSnapshot,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ServerAuth } from "../auth/Services/ServerAuth.ts";
import { requestRemoteAddress } from "../auth/utils.ts";
import { ServerConfig } from "../config.ts";
import { allowRefusal, mayAllowRequests } from "./approvalClient.ts";
import { normalizeDispatchCommand, toDispatchCommandError } from "./Normalizer.ts";
import {
  messageSentFromSession,
  sessionDevicePlace,
  withMessageSentFrom,
  writesUserMessage,
} from "./messageSentFrom.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const respondToOrchestrationHttpError = (
  error: OrchestrationDispatchCommandError | OrchestrationGetSnapshotError,
) =>
  Effect.gen(function* () {
    if (error._tag === "OrchestrationGetSnapshotError") {
      yield* Effect.logError("orchestration http route failed", {
        message: error.message,
        cause: error.cause,
      });
      return HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 500 });
    }

    return HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 400 });
  });

const authenticateOwnerSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* ServerAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request);
  if (session.role !== "owner") {
    return yield* new OrchestrationDispatchCommandError({
      message: "Only owner sessions can manage projects.",
    });
  }
  return session;
});

export const orchestrationProjectCatalogRouteLayer = HttpRouter.add(
  "GET",
  "/api/orchestration/projects",
  Effect.gen(function* () {
    yield* authenticateOwnerSession;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const snapshot = yield* projectionSnapshotQuery.getProjectCatalog().pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationGetSnapshotError({
            message: "Failed to load orchestration project catalog.",
            cause,
          }),
      ),
    );
    return HttpServerResponse.jsonUnsafe(snapshot satisfies OrchestrationProjectCatalogSnapshot, {
      status: 200,
    });
  }).pipe(
    Effect.catchTag("OrchestrationDispatchCommandError", respondToOrchestrationHttpError),
    Effect.catchTag("OrchestrationGetSnapshotError", respondToOrchestrationHttpError),
  ),
);

export const orchestrationDispatchRouteLayer = HttpRouter.add(
  "POST",
  "/api/orchestration/dispatch",
  Effect.gen(function* () {
    const session = yield* authenticateOwnerSession;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const command = yield* HttpServerRequest.schemaBodyJson(ClientOrchestrationCommand).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationDispatchCommandError({
            message: "Invalid orchestration command payload.",
            cause,
          }),
      ),
    );
    if (command.type === "thread.peer-message.respond") {
      return HttpServerResponse.jsonUnsafe(
        { error: "Answer this request on the message approval card." },
        { status: 403 },
      );
    }
    // The app connection checks the answering device and live work (including
    // terminals and schedule requests) before it submits a thread action.
    if (command.type === "thread.action.respond") {
      return HttpServerResponse.jsonUnsafe(
        { error: "Answer this request on the thread action card." },
        { status: 403 },
      );
    }
    const config = yield* ServerConfig;
    // The socket's own address: a page's scripts can write a proxy's header here.
    const connectedFrom = requestRemoteAddress(yield* HttpServerRequest.HttpServerRequest);
    const mayAllow = mayAllowRequests({ ...session, connectedFrom }, config.mode);
    if (!mayAllow) {
      const refusal = yield* allowRefusal(command, yield* ProjectionSnapshotQuery);
      if (refusal !== undefined) {
        return HttpServerResponse.jsonUnsafe({ error: refusal }, { status: 403 });
      }
    }
    const normalized = yield* normalizeDispatchCommand(command);
    const normalizedCommand = writesUserMessage(normalized)
      ? withMessageSentFrom(
          normalized,
          messageSentFromSession(session, sessionDevicePlace(session)),
          mayAllow,
        )
      : normalized;
    // No ThreadBootstrap here: the app's first sends go over the WebSocket, and
    // the decider refuses a command whose `bootstrap` reaches it. The caller
    // gets that reason.
    const result = yield* orchestrationEngine
      .dispatch(normalizedCommand)
      .pipe(
        Effect.mapError((cause) =>
          toDispatchCommandError(cause, "Failed to dispatch orchestration command."),
        ),
      );
    return HttpServerResponse.jsonUnsafe(result, { status: 200 });
  }).pipe(Effect.catchTag("OrchestrationDispatchCommandError", respondToOrchestrationHttpError)),
);

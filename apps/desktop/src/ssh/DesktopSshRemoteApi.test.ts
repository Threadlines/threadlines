import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DesktopSshRemoteApi from "./DesktopSshRemoteApi.ts";

it.effect("signs in under the app's name, which the server tells it from a browser by", () => {
  const names: Array<string | undefined> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      names.push(request.headers["user-agent"]);
      return HttpClientResponse.fromWeb(request, Response.json({}));
    }),
  );
  return Effect.gen(function* () {
    const api = yield* DesktopSshRemoteApi.DesktopSshRemoteApi;
    const httpBaseUrl = "http://127.0.0.1:41773/";
    yield* Effect.ignore(api.bootstrapBearerSession({ httpBaseUrl, credential: "code" }));
    yield* Effect.ignore(api.issueWebSocketToken({ httpBaseUrl, bearerToken: "token" }));
    assert.equal(names.length, 2);
    for (const name of names) assert.match(name ?? "", /\bElectron\//u);
  }).pipe(
    Effect.provide(
      DesktopSshRemoteApi.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http))),
    ),
  );
});

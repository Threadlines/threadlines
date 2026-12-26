import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NodeHttp from "node:http";

/**
 * Drop-in replacement for `NodeHttpServer.layerTest` that binds `127.0.0.1`
 * instead of the `::` wildcard. On macOS, binding `::` with `port: 0` can
 * receive a port already bound on `127.0.0.1` by another worker or process,
 * causing subsequent `http://127.0.0.1:<port>` requests to hit that other
 * listener instead of this test server.
 */
export const loopbackHttpServerLayerTest = HttpServer.layerTestClient.pipe(
  Layer.provide(
    Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
    ),
  ),
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 })),
);

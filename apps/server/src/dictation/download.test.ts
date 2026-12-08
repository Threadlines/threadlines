import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { DictationDownloader, DictationDownloaderLive } from "./download.ts";

const makeStubDownloader = (
  handler: (request: HttpClientRequest.HttpClientRequest, signal: AbortSignal) => Response,
) =>
  DictationDownloaderLive.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, _url, signal) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, handler(request, signal))),
        ),
      ),
    ),
  );

const withHttpServer = <A, E, R>(
  handler: NodeHttp.RequestListener,
  use: (baseUrl: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer(handler);
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) => {
      const address = server.address() as AddressInfo;
      return use(`http://127.0.0.1:${address.port}`);
    },
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections?.();
        server.close(() => resume(Effect.void));
      }),
  );

it.layer(NodeServices.layer)("DictationDownloaderLive", (it) => {
  it.effect("downloads a file at its exact expected size and requests identity encoding", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const destPath = path.join(dir, "model.onnx");
      const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
      let seenAcceptEncoding: string | undefined;
      const progress: Array<number> = [];

      const layer = makeStubDownloader((request) => {
        seenAcceptEncoding = request.headers["accept-encoding"];
        return new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      });

      yield* Effect.gen(function* () {
        const downloader = yield* DictationDownloader;
        yield* downloader.downloadFile({
          url: "https://example.test/model.onnx",
          destPath,
          expectedBytes: payload.byteLength,
          onProgress: (bytes) => Effect.sync(() => void progress.push(bytes)),
        });
      }).pipe(Effect.provide(layer));

      assert.equal(seenAcceptEncoding, "identity");
      assert.deepEqual(progress, [payload.byteLength]);
      assert.deepEqual(yield* fs.readFile(destPath), payload);
      assert.isFalse(yield* fs.exists(`${destPath}.part`));
    }),
  );

  it.effect("fails before reading the body when content-length disagrees with expectedBytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const destPath = path.join(dir, "encoder.int8.onnx");
      let bodyPulled = false;
      let aborted = false;

      const layer = makeStubDownloader((_request, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              bodyPulled = true;
              controller.enqueue(new Uint8Array(10));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          status: 200,
          headers: { "content-length": "652282309" },
        });
      });

      const error = yield* Effect.gen(function* () {
        const downloader = yield* DictationDownloader;
        return yield* downloader
          .downloadFile({
            url: "https://example.test/encoder.int8.onnx",
            destPath,
            expectedBytes: 652184296,
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));

      assert.include(error.message, "declared 652282309 bytes, expected 652184296");
      assert.isFalse(bodyPulled);
      assert.isTrue(aborted);
      assert.isFalse(yield* fs.exists(destPath));
      assert.isFalse(yield* fs.exists(`${destPath}.part`));
    }),
  );

  it.effect("skips the content-length pre-check when content-encoding is compressed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const destPath = path.join(dir, "tokens.txt");
      const payload = new TextEncoder().encode("hello world");

      const layer = makeStubDownloader(
        () =>
          new Response(payload, {
            status: 200,
            headers: {
              "content-encoding": "gzip",
              "content-length": "4",
            },
          }),
      );

      yield* Effect.gen(function* () {
        const downloader = yield* DictationDownloader;
        yield* downloader.downloadFile({
          url: "https://example.test/tokens.txt",
          destPath,
          expectedBytes: payload.byteLength,
        });
      }).pipe(Effect.provide(layer));

      assert.deepEqual(yield* fs.readFile(destPath), payload);
    }),
  );

  it.effect("aborts mid-stream and deletes the part file when a stream exceeds expectedBytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const destPath = path.join(dir, "chunked.onnx");
      let chunksSent = 0;

      const layer = makeStubDownloader(() => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksSent += 1;
            controller.enqueue(new Uint8Array(4));
            if (chunksSent >= 10) {
              controller.close();
            }
          },
        });
        return new Response(body, { status: 200 });
      });

      const error = yield* Effect.gen(function* () {
        const downloader = yield* DictationDownloader;
        return yield* downloader
          .downloadFile({
            url: "https://example.test/chunked.onnx",
            destPath,
            expectedBytes: 6,
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));

      assert.include(error.message, "exceeded expected size of 6 bytes");
      assert.isBelow(chunksSent, 10);
      assert.isFalse(yield* fs.exists(destPath));
      assert.isFalse(yield* fs.exists(`${destPath}.part`));
    }),
  );

  it.effect("fails and deletes the part file when a stream ends short of expectedBytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const destPath = path.join(dir, "short.onnx");

      const layer = makeStubDownloader(() => new Response(new Uint8Array(3), { status: 200 }));

      const error = yield* Effect.gen(function* () {
        const downloader = yield* DictationDownloader;
        return yield* downloader
          .downloadFile({
            url: "https://example.test/short.onnx",
            destPath,
            expectedBytes: 6,
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));

      assert.include(error.message, "returned 3 bytes, expected 6");
      assert.isFalse(yield* fs.exists(destPath));
      assert.isFalse(yield* fs.exists(`${destPath}.part`));
    }),
  );

  it.effect("streams matching responses and rejects mismatched lengths over FetchHttpClient", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-dictation-dl-" });
      const okPayload = Buffer.from("parakeet-weights");

      yield* withHttpServer(
        (req, res) => {
          if (req.url === "/ok") {
            res.writeHead(200, { "content-length": String(okPayload.byteLength) });
            res.end(okPayload);
            return;
          }
          res.writeHead(200, { "content-length": "999999" });
          res.write(Buffer.alloc(1024));
        },
        (baseUrl) =>
          Effect.gen(function* () {
            const downloader = yield* DictationDownloader;
            const okPath = path.join(dir, "ok.bin");
            yield* downloader.downloadFile({
              url: `${baseUrl}/ok`,
              destPath: okPath,
              expectedBytes: okPayload.byteLength,
            });
            assert.deepEqual(Buffer.from(yield* fs.readFile(okPath)), okPayload);

            const badPath = path.join(dir, "bad.bin");
            const error = yield* downloader
              .downloadFile({
                url: `${baseUrl}/mismatch`,
                destPath: badPath,
                expectedBytes: 123,
              })
              .pipe(Effect.flip);
            assert.include(error.message, "declared 999999 bytes, expected 123");
            assert.isFalse(yield* fs.exists(badPath));
            assert.isFalse(yield* fs.exists(`${badPath}.part`));
          }).pipe(
            Effect.provide(DictationDownloaderLive.pipe(Layer.provide(FetchHttpClient.layer))),
          ),
      );
    }),
  );
});

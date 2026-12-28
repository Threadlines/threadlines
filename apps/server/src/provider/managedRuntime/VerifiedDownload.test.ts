// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vitest";

import { type DownloadFetch, downloadVerified } from "./VerifiedDownload.ts";

/**
 * Sends `chunks` this far apart, then closes, or goes silent when `hangs`.
 * Like `fetch`, it breaks the body off when the signal aborts.
 */
const serve =
  (chunks: ReadonlyArray<string>, options: { gapMs: number; hangs: boolean }): DownloadFetch =>
  (_url, { signal }) =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            signal?.addEventListener("abort", () => controller.error(signal.reason));
            for (const chunk of chunks) {
              await new Promise((resolve) => setTimeout(resolve, options.gapMs));
              controller.enqueue(new TextEncoder().encode(chunk));
            }
            if (!options.hangs) controller.close();
          },
        }),
      ),
    );

describe("downloadVerified", () => {
  it("waits as long as bytes arrive, and ends a download that goes silent", async () => {
    const folder = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "verified-download-"));
    const chunks = ["a", "b", "c", "d", "e", "f"];
    const run = (name: string, hangs: boolean) =>
      downloadVerified({
        fetch: serve(chunks, { gapMs: 100, hangs }),
        label: "Node.js",
        url: "https://example.test/node.tar.gz",
        destination: NodePath.join(folder, name),
        bytes: chunks.length,
        sha256: NodeCrypto.createHash("sha256").update(chunks.join("")).digest("hex"),
        signal: new AbortController().signal,
        onReceived: () => {},
        stallLimitMs: 400,
      });
    try {
      // Takes longer than the limit in all.
      expect(await run("slow", false)).toBe(chunks.length);
      await expect(run("silent", true)).rejects.toMatchObject({
        reason: "download",
        message: "The Node.js download stopped. Check your internet connection and try again.",
      });
    } finally {
      await NodeFS.rm(folder, { recursive: true, force: true });
    }
  });
});

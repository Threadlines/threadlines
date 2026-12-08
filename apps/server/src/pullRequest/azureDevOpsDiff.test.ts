import { assert, describe, it } from "@effect/vitest";
import { parsePatchFiles } from "@pierre/diffs";

import {
  AzureDevOpsZipSizeLimitError,
  buildAzureDevOpsUnifiedDiff,
  extractAzureDevOpsBlobsFromZip,
  quoteGitPath,
  type ExtractedAzureDevOpsBlob,
} from "./azureDevOpsDiff.ts";
import { extractPullRequestDiffFileDigests } from "./pullRequestDiff.ts";

/** Builds a valid uncompressed (STORE) PKZIP archive in memory for tests. */
function makeStoredZip(
  entries: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>,
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const size = entry.data.byteLength;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.byteLength + nameBuf.byteLength + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDir.byteLength, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, endRecord]);
}

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";
const SHA_D = "dddddddddddddddddddddddddddddddddddddddd";

describe("extractAzureDevOpsBlobsFromZip", () => {
  it("extracts only verified expected 40-char SHA-1 entries and ignores non-SHA or unexpected entries", async () => {
    const zip = makeStoredZip([
      { name: SHA_A, data: Buffer.from("hello\n", "utf8") },
      { name: "nested/not-a-sha.txt", data: Buffer.from("bad", "utf8") },
      { name: SHA_B, data: Buffer.from("unexpected", "utf8") },
    ]);

    const extracted = await extractAzureDevOpsBlobsFromZip(zip, new Set([SHA_A]));

    assert.equal(extracted.size, 1);
    assert.equal(extracted.get(SHA_A)?.oversized, false);
    assert.equal(extracted.get(SHA_A)?.bytes.toString("utf8"), "hello\n");
  });

  it("rejects archives containing path-traversal entry names", async () => {
    const zip = makeStoredZip([{ name: "../escape.txt", data: Buffer.from("bad", "utf8") }]);

    let caught: unknown = null;
    try {
      await extractAzureDevOpsBlobsFromZip(zip, new Set([SHA_A]));
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof Error);
  });

  it("marks individual oversized blobs without discarding normal blobs in the same ZIP", async () => {
    const zip = makeStoredZip([
      { name: SHA_A, data: Buffer.from("small file\n", "utf8") },
      { name: SHA_B, data: Buffer.alloc(2_048, 0x41) },
    ]);

    const extracted = await extractAzureDevOpsBlobsFromZip(zip, new Set([SHA_A, SHA_B]), {
      maxEntryBytes: 1_024,
    });

    assert.equal(extracted.get(SHA_A)?.oversized, false);
    assert.equal(extracted.get(SHA_A)?.bytes.toString("utf8"), "small file\n");
    assert.equal(extracted.get(SHA_B)?.oversized, true);
    assert.equal(extracted.get(SHA_B)?.bytes.byteLength, 0);
  });

  it("throws AzureDevOpsZipSizeLimitError when total uncompressed bytes exceed the batch limit", async () => {
    const zip = makeStoredZip([
      { name: SHA_A, data: Buffer.alloc(600, 0x61) },
      { name: SHA_B, data: Buffer.alloc(600, 0x62) },
    ]);

    let caught: unknown = null;
    try {
      await extractAzureDevOpsBlobsFromZip(zip, new Set([SHA_A, SHA_B]), {
        maxEntryBytes: 1_000,
        maxTotalUncompressedBytes: 1_000,
      });
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof AzureDevOpsZipSizeLimitError);
  });
});

describe("buildAzureDevOpsUnifiedDiff", () => {
  it("produces valid Git patches for add, edit, delete, pure rename, and rename-with-edit that @pierre/diffs parses", () => {
    const blobs = new Map<string, ExtractedAzureDevOpsBlob>([
      [SHA_A, { bytes: Buffer.from("one\ntwo\nthree\n", "utf8"), oversized: false }],
      [SHA_B, { bytes: Buffer.from("one\nTWO\nthree\n", "utf8"), oversized: false }],
      [SHA_C, { bytes: Buffer.from("added line\n", "utf8"), oversized: false }],
      [SHA_D, { bytes: Buffer.from("old line\n", "utf8"), oversized: false }],
    ]);

    const diff = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "edit",
          path: "src/app.ts",
          oldPath: "src/app.ts",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
        {
          kind: "add",
          path: "src/new.ts",
          oldPath: "src/new.ts",
          oldObjectId: null,
          newObjectId: SHA_C,
        },
        {
          kind: "delete",
          path: "src/gone.ts",
          oldPath: "src/gone.ts",
          oldObjectId: SHA_D,
          newObjectId: null,
        },
        {
          kind: "rename",
          path: "src/moved.ts",
          oldPath: "src/orig.ts",
          oldObjectId: SHA_C,
          newObjectId: SHA_C,
        },
        {
          kind: "rename",
          path: "src/renamed-edit.ts",
          oldPath: "src/old-edit.ts",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
      ],
      blobs,
      truncated: false,
      headSha: SHA_B,
    });

    assert.equal(diff.truncated, false);
    assert.equal(diff.headSha, SHA_B);

    const parsed = parsePatchFiles(diff.patch);
    const files = parsed.flatMap((entry) => entry.files);
    assert.deepStrictEqual(
      files.map((file) => [file.name, file.prevName ?? null, file.type]),
      [
        ["src/app.ts", null, "change"],
        ["src/new.ts", null, "new"],
        ["src/gone.ts", null, "deleted"],
        ["src/moved.ts", "src/orig.ts", "rename-pure"],
        ["src/renamed-edit.ts", "src/old-edit.ts", "rename-changed"],
      ],
    );

    const digests = extractPullRequestDiffFileDigests(diff.patch);
    for (const path of [
      "src/app.ts",
      "src/new.ts",
      "src/gone.ts",
      "src/moved.ts",
      "src/renamed-edit.ts",
    ]) {
      assert.isString(digests.get(path), `expected non-null digest for ${path}`);
    }
  });

  it("preserves CRLF changes and no-newline-at-EOF markers for viewed-state digests", () => {
    const lfBlobs = new Map<string, ExtractedAzureDevOpsBlob>([
      [SHA_A, { bytes: Buffer.from("one\ntwo", "utf8"), oversized: false }],
      [SHA_B, { bytes: Buffer.from("one\ntwo\n", "utf8"), oversized: false }],
    ]);
    const crlfBlobs = new Map<string, ExtractedAzureDevOpsBlob>([
      [SHA_A, { bytes: Buffer.from("one\ntwo\n", "utf8"), oversized: false }],
      [SHA_B, { bytes: Buffer.from("one\r\ntwo\r\n", "utf8"), oversized: false }],
    ]);

    const eofDiff = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "edit",
          path: "eof.txt",
          oldPath: "eof.txt",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
      ],
      blobs: lfBlobs,
      truncated: false,
    });
    assert.include(eofDiff.patch, "\\ No newline at end of file");

    const crlfDiff = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "edit",
          path: "crlf.txt",
          oldPath: "crlf.txt",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
      ],
      blobs: crlfBlobs,
      truncated: false,
    });
    assert.include(crlfDiff.patch, "+one\r\n");
    assert.isString(extractPullRequestDiffFileDigests(crlfDiff.patch).get("crlf.txt"));
  });

  it("emits binary placeholders with real blob index hashes so binary replacements invalidate viewed state", () => {
    const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
    const png3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]);

    const diff1 = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "edit",
          path: "logo.png",
          oldPath: "logo.png",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
      ],
      blobs: new Map([
        [SHA_A, { bytes: png1, oversized: false }],
        [SHA_B, { bytes: png2, oversized: false }],
      ]),
      truncated: false,
    });
    const diff2 = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "edit",
          path: "logo.png",
          oldPath: "logo.png",
          oldObjectId: SHA_A,
          newObjectId: SHA_C,
        },
      ],
      blobs: new Map([
        [SHA_A, { bytes: png1, oversized: false }],
        [SHA_C, { bytes: png3, oversized: false }],
      ]),
      truncated: false,
    });

    assert.include(diff1.patch, "Binary files a/logo.png and b/logo.png differ");
    const digest1 = extractPullRequestDiffFileDigests(diff1.patch).get("logo.png");
    const digest2 = extractPullRequestDiffFileDigests(diff2.patch).get("logo.png");
    assert.isString(digest1);
    assert.isString(digest2);
    assert.notEqual(digest1, digest2);
  });

  it("quotes paths containing spaces, quotes, or non-ASCII bytes and yields null digests when a blob is missing", () => {
    const spacedPath = 'dir with spaces/file "1" café.ts';
    assert.ok(quoteGitPath(spacedPath).startsWith('"'));

    const diff = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "add",
          path: spacedPath,
          oldPath: spacedPath,
          oldObjectId: null,
          newObjectId: SHA_A,
        },
        {
          kind: "edit",
          path: "missing.ts",
          oldPath: "missing.ts",
          oldObjectId: SHA_A,
          newObjectId: SHA_B,
        },
      ],
      blobs: new Map([
        [SHA_A, { bytes: Buffer.from("export const x = 1;\n", "utf8"), oversized: false }],
      ]),
      truncated: false,
    });

    const digests = extractPullRequestDiffFileDigests(diff.patch);
    assert.isString(digests.get(spacedPath));
    assert.equal(digests.get("missing.ts"), null);
  });

  it("handles short-line files with >130k lines below the 512 KiB blob limit without throwing RangeError", () => {
    // 140,000 two-byte lines = 280 KiB (< 512 KiB limit), exceeding V8's spread argument limit.
    const manyLines = "x\n".repeat(140_000);
    const diff = buildAzureDevOpsUnifiedDiff({
      changes: [
        {
          kind: "add",
          path: "big-lines.txt",
          oldPath: "big-lines.txt",
          oldObjectId: null,
          newObjectId: SHA_A,
        },
      ],
      blobs: new Map([[SHA_A, { bytes: Buffer.from(manyLines, "utf8"), oversized: false }]]),
      truncated: false,
    });

    assert.include(diff.patch, "diff --git a/big-lines.txt b/big-lines.txt");
    assert.include(diff.patch, "@@ -0,0 +1,140000 @@");
  });
});

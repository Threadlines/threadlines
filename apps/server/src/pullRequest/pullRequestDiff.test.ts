import { assert, describe, it } from "@effect/vitest";

import { capPullRequestDiff, extractPullRequestDiffFileDigests } from "./pullRequestDiff.ts";

describe("capPullRequestDiff", () => {
  const fileBlock = (path: string, padding: number) =>
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -0,0 +1,1 @@",
      `+${"x".repeat(padding)}`,
      "",
    ].join("\n");

  it("leaves a patch under the cap alone", () => {
    const patch = `${fileBlock("a.ts", 10)}${fileBlock("b.ts", 10)}`;

    assert.deepStrictEqual(capPullRequestDiff({ patch, truncated: false }), {
      patch,
      truncated: false,
    });
  });

  it("cuts an over-cap patch at the last whole file", () => {
    const patch = `${fileBlock("a.ts", 40)}${fileBlock("b.ts", 40)}${fileBlock("c.ts", 40)}`;
    const maxBytes = fileBlock("a.ts", 40).length + fileBlock("b.ts", 40).length + 10;

    const result = capPullRequestDiff({ patch, truncated: false, maxBytes });

    assert.equal(result.truncated, true);
    assert.equal(result.patch, `${fileBlock("a.ts", 40)}${fileBlock("b.ts", 40)}`);
  });

  it("drops the half-read file when the process runner truncated the patch", () => {
    const patch = `${fileBlock("a.ts", 20)}diff --git a/b.ts b/b.ts\n--- a/b.ts\n`;

    const result = capPullRequestDiff({ patch, truncated: true });

    assert.equal(result.truncated, true);
    assert.equal(result.patch, fileBlock("a.ts", 20));
  });

  it("cuts a single over-cap file at its last whole line", () => {
    const patch = `${fileBlock("a.ts", 400)}`;

    const result = capPullRequestDiff({ patch, truncated: false, maxBytes: 60 });

    assert.equal(result.truncated, true);
    assert.ok(result.patch.length <= 60);
    assert.ok(result.patch.endsWith("\n"));
  });
});

describe("extractPullRequestDiffFileDigests", () => {
  it("keeps a/config distinct from config and ignores index lines on text rebases", () => {
    const first = [
      "diff --git a/a/config b/a/config",
      "index 1111111..2222222 100644",
      "--- a/a/config",
      "+++ b/a/config",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/config b/config",
      "index 3333333..4444444 100644",
      "--- a/config",
      "+++ b/config",
      "@@ -1 +1 @@",
      "-one",
      "+two",
      "",
    ].join("\n");

    const rebased = first
      .replace("index 1111111..2222222 100644", "index 9999999..aaaaaaa 100644")
      .replace("index 3333333..4444444 100644", "index bbbbbbb..ccccccc 100644");

    const firstDigests = extractPullRequestDiffFileDigests(first);
    const rebasedDigests = extractPullRequestDiffFileDigests(rebased);

    assert.isTrue(firstDigests.has("a/config"));
    assert.isTrue(firstDigests.has("config"));
    assert.notEqual(firstDigests.get("a/config"), firstDigests.get("config"));
    assert.equal(firstDigests.get("a/config"), rebasedDigests.get("a/config"));
    assert.equal(firstDigests.get("config"), rebasedDigests.get("config"));
  });

  it("changes the digest when a binary file's index line changes", () => {
    const v1 = [
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
      "",
    ].join("\n");
    const v2 = v1.replace("2222222", "3333333");

    const d1 = extractPullRequestDiffFileDigests(v1).get("assets/logo.png");
    const d2 = extractPullRequestDiffFileDigests(v2).get("assets/logo.png");
    assert.isNotNull(d1);
    assert.isNotNull(d2);
    assert.notEqual(d1, d2);
  });

  it("returns null digest for withheld header-only blocks and truncated single-file patches", () => {
    const withheld = [
      "diff --git a/huge.json b/huge.json",
      "--- a/huge.json",
      "+++ b/huge.json",
      "",
    ].join("\n");
    assert.equal(extractPullRequestDiffFileDigests(withheld).get("huge.json"), null);

    const truncatedSingleFile = [
      "diff --git a/src/big.ts b/src/big.ts",
      "--- a/src/big.ts",
      "+++ b/src/big.ts",
      "@@ -1,2 +1,3 @@",
      "+line",
      "",
    ].join("\n");
    assert.equal(
      extractPullRequestDiffFileDigests(truncatedSingleFile, { truncated: true }).get("src/big.ts"),
      null,
    );
  });

  it("changes the digest when a text file changes between LF and CRLF line endings", () => {
    const lfPatch = [
      "diff --git a/script.sh b/script.sh",
      "index 1111111..2222222 100644",
      "--- /dev/null",
      "+++ b/script.sh",
      "@@ -0,0 +1 @@",
      "+echo hi",
      "",
    ].join("\n");
    const crlfPatch = [
      "diff --git a/script.sh b/script.sh",
      "index 1111111..3333333 100644",
      "--- /dev/null",
      "+++ b/script.sh",
      "@@ -0,0 +1 @@",
      "+echo hi\r",
      "",
    ].join("\n");

    const lfDigest = extractPullRequestDiffFileDigests(lfPatch).get("script.sh");
    const crlfDigest = extractPullRequestDiffFileDigests(crlfPatch).get("script.sh");
    assert.isString(lfDigest);
    assert.isString(crlfDigest);
    assert.notEqual(lfDigest, crlfDigest);
  });

  it("keeps a complete first file trackable when capPullRequestDiff drops an oversized second file", () => {
    const firstFile = [
      "diff --git a/small.ts b/small.ts",
      "--- a/small.ts",
      "+++ b/small.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    const hugeSecondFile = [
      "diff --git a/huge.ts b/huge.ts",
      "--- a/huge.ts",
      "+++ b/huge.ts",
      "@@ -1 +1 @@",
      `+${"z".repeat(400)}`,
      "",
    ].join("\n");
    const capped = capPullRequestDiff({
      patch: `${firstFile}${hugeSecondFile}`,
      truncated: false,
      maxBytes: firstFile.length + 40,
    });
    assert.equal(capped.truncated, true);
    assert.equal(capped.partialLastFile, undefined);

    const digests = extractPullRequestDiffFileDigests(capped.patch, {
      truncated: capped.truncated,
      partialLastFile: capped.partialLastFile === true,
    });
    assert.isString(digests.get("small.ts"));
  });
});

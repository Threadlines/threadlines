import { assert, describe, it } from "@effect/vitest";

import { assertOcrIsPublishSafe } from "./marketing-media.ts";

describe("marketing media", () => {
  it("rejects stateless and classic GitHub tokens in OCR text while allowing placeholders", () => {
    const statelessGhsToken = [
      "ghs",
      "123456",
      `${"eyJhbGciOiJSUzI1NiJ9"}-${"a".repeat(8)}.${"eyJpc3MiOiJnaXRodWIifQ"}${"b-c_d".repeat(48)}.${"sig-part_123".repeat(18)}`,
    ].join("_");
    const earlyHyphenStatelessToken = ["ghs", "1", "ab-cd.ef-gh_ij.kl-mn_op"].join("_");
    const classicToken = ["ghp", "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8"].join("_");

    assert.isAbove(statelessGhsToken.length, 500);
    assert.throws(
      () => assertOcrIsPublishSafe(`export GH_TOKEN=${statelessGhsToken}`),
      /possible GitHub token/,
    );
    assert.throws(
      () => assertOcrIsPublishSafe(`token ${earlyHyphenStatelessToken}`),
      /possible GitHub token/,
    );
    assert.throws(() => assertOcrIsPublishSafe(`token ${classicToken}`), /possible GitHub token/);

    assert.doesNotThrow(() => assertOcrIsPublishSafe("Personal access token placeholder ghp_..."));
    assert.doesNotThrow(() =>
      assertOcrIsPublishSafe(`masked ${["ghs", ".".repeat(24)].join("_")}`),
    );
    assert.doesNotThrow(() =>
      assertOcrIsPublishSafe(`masked ${["ghp", "-".repeat(24)].join("_")}`),
    );
  });
});

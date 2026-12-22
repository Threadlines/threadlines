import { assert, describe, it } from "@effect/vitest";

import { deriveStartupStatusPayload, renderStartupStatusHtml } from "./startupStatusHtml.ts";

describe("startupStatusHtml", () => {
  it("derives determinate step progress for pending migrations", () => {
    const step1 = deriveStartupStatusPayload(
      {
        displayName: "Threadlines",
        mode: "migrating",
        currentStep: 1,
        totalSteps: 4,
        migrationId: 124,
        latestMigrationId: 127,
      },
      { dark: false },
    );
    assert.equal(step1.title, "Updating Threadlines data");
    assert.equal(step1.stepLabel, "Step 1 of 4");
    assert.equal(step1.progressPercent, 13);

    const compacting = deriveStartupStatusPayload(
      { displayName: "Threadlines", mode: "compacting" },
      { dark: true },
    );
    assert.equal(compacting.title, "Shrinking the Threadlines database");
    assert.equal(compacting.progressPercent, null);

    const finalizing = deriveStartupStatusPayload(
      { displayName: "Threadlines", mode: "finalizing" },
      { dark: true },
    );
    assert.equal(finalizing.stepLabel, "Finishing startup...");
    assert.equal(finalizing.progressPercent, 100);

    const starting = deriveStartupStatusPayload(
      { displayName: "Threadlines", mode: "starting" },
      { dark: true },
    );
    assert.equal(starting.title, "Starting Threadlines");
    assert.equal(starting.progressPercent, null);
  });

  it("renders strict CSP HTML with escaped copy and theme attributes", () => {
    const html = renderStartupStatusHtml(
      {
        displayName: "Threadlines <Nightly>",
        mode: "migrating",
        currentStep: 2,
        totalSteps: 3,
      },
      { dark: true, background: "#101418" },
    );
    assert.include(html, 'data-theme="dark"');
    assert.include(html, 'style="--bg:#101418"');
    assert.include(html, "script-src 'none'");
    assert.include(html, "Updating Threadlines &lt;Nightly&gt; data");
    assert.include(html, "Step 2 of 3");
    assert.notInclude(html, "<script");
  });
});

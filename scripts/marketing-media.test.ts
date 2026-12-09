import * as ChildProcess from "node:child_process";
import * as FileSystem from "node:fs";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";

import { resolveDefaultMarketingStudioRoot } from "./lib/marketing-studio-paths.ts";
import {
  assertCaptureWindowFullyVisible,
  assertOcrIsPublishSafe,
  parseCaptureManifest,
  SHOWCASE_THEME_IDS,
  showcaseTheme,
} from "./marketing-media.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = NodePath.join(
  repoRoot,
  "scripts/fixtures/marketing-studio/capture-scenes.json",
);
const marketingPublicRoot = NodePath.join(repoRoot, "apps/marketing/public");

describe("marketing media", () => {
  it("loads a coherent deterministic capture manifest", () => {
    const manifest = parseCaptureManifest(JSON.parse(FileSystem.readFileSync(fixturePath, "utf8")));

    assert.equal(manifest.release, "0.3.0");
    assert.deepEqual(manifest.geometry, {
      logicalWidth: 1600,
      logicalHeight: 934,
      deviceScaleFactor: 2,
      masterWidth: 3200,
      masterHeight: 1868,
      framesPerSecond: 60,
      colorSpace: "bt709",
    });
    assert.equal(manifest.scenes.filter((scene) => scene.kind === "motion").length, 6);
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "platform-macos")?.windowMode,
      "native",
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "sidebar-attention-states-dark")?.cursorMode,
      "hidden",
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "agent-browser-workflow-light")?.cursorMode,
      "native",
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "agent-browser-workflow-dark")?.durationSeconds,
      20,
    );
    assert.match(
      manifest.scenes.find((scene) => scene.id === "agent-browser-workflow-dark")?.story ?? "",
      /Annotate.+attach.+composer.+live preview/i,
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "workspace-four-panel-overview-dark")
        ?.sourceControlOpen,
      true,
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "workspace-four-panel-overview-dark")
        ?.cursorMode,
      "native",
    );
    assert.equal(
      manifest.scenes.find((scene) => scene.id === "workspace-four-panel-overview-dark")
        ?.durationSeconds,
      20,
    );
    assert.equal(
      manifest.scenes
        .filter((scene) => scene.kind === "motion")
        .every((scene) =>
          manifest.scenes.some(
            (candidate) =>
              candidate.id ===
              scene.id.replace(/-(?:dark|light)$/, `-${scene.theme === "dark" ? "light" : "dark"}`),
          ),
        ),
      true,
    );
  });

  it("takes a showcase theme with a Glass level, and keeps Glass to showcase themes", () => {
    const withScene = (scene: Record<string, unknown>) => {
      const raw = JSON.parse(FileSystem.readFileSync(fixturePath, "utf8")) as {
        scenes: Record<string, unknown>[];
      };
      raw.scenes = [{ ...raw.scenes.find((candidate) => candidate.kind === "still"), ...scene }];
      return raw;
    };
    const manifest = parseCaptureManifest(
      withScene({ id: "look", theme: "sommarstuga", glass: 80 }),
    );
    assert.equal(manifest.scenes[0]?.theme, "sommarstuga");
    assert.equal(manifest.scenes[0]?.glass, 80);
    assert.throws(
      () => parseCaptureManifest(withScene({ id: "look", theme: "sommarstuga" })),
      /needs a whole-number glass from 0 to 100/,
    );
    assert.throws(
      () => parseCaptureManifest(withScene({ id: "look", theme: "tokyo-rain", glass: 101 })),
      /needs a whole-number glass/,
    );
    assert.throws(
      () => parseCaptureManifest(withScene({ id: "look", theme: "dark", glass: 80 })),
      /only a showcase theme has/,
    );
    assert.throws(
      () => parseCaptureManifest(withScene({ id: "look", theme: "solarized", glass: 80 })),
      /scene 1 is invalid/,
    );
    assert.equal(
      parseCaptureManifest(
        withScene({ id: "look", theme: "tokyo-rain", glass: 80, stagedStory: "rooms" }),
      ).scenes[0]?.stagedStory,
      "rooms",
    );
    assert.throws(
      () => parseCaptureManifest(withScene({ id: "look", screen: "settings" })),
      /scene 1 is invalid/,
    );
  });

  it("finds every showcase theme the way the app will take it", async () => {
    for (const id of SHOWCASE_THEME_IDS) {
      const theme = await showcaseTheme(id);
      assert.isTrue(theme.name.length > 0, id);
      // A file is checked and hashed as the app's import does; a starter is the app's own.
      assert.equal(theme.starter === null, theme.hash !== null, id);
    }
    assert.equal((await showcaseTheme("sommarstuga")).name, "Sommarstuga");
    assert.equal((await showcaseTheme("tokyo-rain")).starter, "tokyo-rain");
  });

  it("rejects manifests whose master and logical geometry disagree", () => {
    const raw = JSON.parse(FileSystem.readFileSync(fixturePath, "utf8")) as {
      geometry: { masterWidth: number };
    };
    raw.geometry.masterWidth = 3199;

    assert.throws(() => parseCaptureManifest(raw), /Master geometry/);
  });

  it("rejects a recording window that macOS would crop at a display edge", () => {
    assert.throws(
      () =>
        assertCaptureWindowFullyVisible({
          windowId: 42,
          bounds: { x: -44, y: 24, width: 1600, height: 934 },
          displays: [{ x: 0, y: 0, width: 1512, height: 982 }],
        }),
      /pad the off-screen edge black/,
    );
    assert.doesNotThrow(() =>
      assertCaptureWindowFullyVisible({
        windowId: 42,
        bounds: { x: 100, y: 100, width: 1600, height: 934 },
        displays: [{ x: 0, y: 0, width: 1800, height: 1169 }],
      }),
    );
  });

  it("uses neutral publish-safe default studio roots", () => {
    assert.equal(
      resolveDefaultMarketingStudioRoot({
        platform: "darwin",
        homeDirectory: "/Users/alice",
      }),
      "/Users/Shared/Threadlines Marketing Studio",
    );
    assert.equal(
      resolveDefaultMarketingStudioRoot({
        platform: "linux",
        homeDirectory: "/home/alice",
      }),
      "/tmp/Threadlines Marketing Studio",
    );
    assert.equal(
      resolveDefaultMarketingStudioRoot({
        platform: "win32",
        homeDirectory: String.raw`C:\Users\alice`,
      }),
      String.raw`C:\Users\Public\Documents\Threadlines Marketing Studio`,
    );
  });

  it("ships the social preview image", () => {
    const socialImagePath = NodePath.join(marketingPublicRoot, "og.png");
    assert.equal(FileSystem.existsSync(socialImagePath), true);
    assert.isAbove(FileSystem.statSync(socialImagePath).size, 10_000);
    assert.equal(FileSystem.existsSync(NodePath.join(marketingPublicRoot, "og-v030.png")), false);
  });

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

  it("prints command help without touching the studio", () => {
    const result = ChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(repoRoot, "scripts/marketing-media.ts"), "help"],
      {
        cwd: repoRoot,
        encoding: "utf8",
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /preflight --scene/);
    assert.match(result.stdout, /record\s+--scene/);
    assert.match(result.stdout, /allow-compressed-master/);
  });
});

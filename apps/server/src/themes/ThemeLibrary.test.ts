import {
  THEME_FILE_FORMAT,
  type ThemeEntry,
  type ThemeError,
  type ThemeManifest,
  ThemeMergeInput,
} from "@threadlines/contracts";
import { themeContentHash } from "@threadlines/shared/themeManifest";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { PagePreviewBrowserError } from "../pages/preview/headlessChrome.ts";
import { PagePreview } from "../pages/preview/PagePreview.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import type { DownloadFetch } from "../provider/managedRuntime/VerifiedDownload.ts";
import { ThemeLibrary, ThemeLibraryLive } from "./ThemeLibrary.ts";
import {
  ThemeLibraryRepository,
  ThemeLibraryRepositoryError,
  ThemeLibraryRepositoryLive,
} from "./ThemeLibraryRepository.ts";
import { makeThemeWorkshop, ThemeWorkshop } from "./ThemeWorkshop.ts";

const aurora: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: "Aurora",
  base: "dark",
  colors: {
    background: "#0a1029",
    foreground: "#e7ecff",
    mutedForeground: "#a3aed2",
    accent: "#2fd6b0",
    accentForeground: "#03231c",
  },
};

const dunes: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: "Dunes",
  base: "light",
  colors: {
    background: "#fbf6ee",
    foreground: "#2a1f16",
    mutedForeground: "#6f5b48",
    accent: "#b8532a",
    accentForeground: "#fff7ef",
  },
};

const FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]); // "wOF2…"
const BOLD_FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 5, 6, 7, 8]); // "wOF2…"
const THUMBNAIL_PNG = "iVBORw0KGgo=";

/** One weight's faces in a Google stylesheet: latin-ext, then latin. */
const googleFaces = (weight: number, latin: string) =>
  `/* latin-ext */\n@font-face { font-weight: ${weight}; src: url(https://fonts.gstatic.com/s/inter/ext.woff2) format('woff2'); }\n/* latin */\n@font-face { font-weight: ${weight}; src: url(${latin}) format('woff2'); }\n`;

/**
 * The fonts hosts, faked, and nothing else: Inter is variable (one file for
 * all weights), Lato is static with 400/500/700, SemiOnly has 400/600,
 * DisplayOne has only 400, and FlakyVar simulates a 503 on multi-weight CSS.
 */
const fakeFonts =
  (asked: Array<string>): DownloadFetch =>
  (url) => {
    asked.push(url);
    const googleMatch =
      /^https:\/\/fonts\.googleapis\.com\/css2\?family=([^:]+):wght@([\d;]+)&/.exec(url);
    if (googleMatch !== null) {
      const family = googleMatch[1]!;
      const requested = googleMatch[2]!.split(";").map(Number);
      if (family === "Inter") {
        return Promise.resolve(
          new Response(
            requested
              .map((weight) => googleFaces(weight, "https://fonts.gstatic.com/s/inter/latin.woff2"))
              .join(""),
          ),
        );
      }
      if (family === "Lato") {
        const offered = new Set([400, 500, 700]);
        if (!requested.every((weight) => offered.has(weight))) {
          return Promise.resolve(new Response("", { status: 400 }));
        }
        return Promise.resolve(
          new Response(
            requested
              .map((weight) =>
                googleFaces(weight, `https://fonts.gstatic.com/s/lato/latin-${weight}.woff2`),
              )
              .join(""),
          ),
        );
      }
      if (family === "SemiOnly") {
        const offered = new Set([400, 600]);
        if (!requested.every((weight) => offered.has(weight))) {
          return Promise.resolve(new Response("", { status: 400 }));
        }
        return Promise.resolve(
          new Response(
            requested
              .map((weight) =>
                googleFaces(weight, `https://fonts.gstatic.com/s/semionly/latin-${weight}.woff2`),
              )
              .join(""),
          ),
        );
      }
      if (family === "DisplayOne") {
        if (!requested.every((weight) => weight === 400)) {
          return Promise.resolve(new Response("", { status: 400 }));
        }
        return Promise.resolve(
          new Response(googleFaces(400, "https://fonts.gstatic.com/s/displayone/latin-400.woff2")),
        );
      }
      if (family === "Unlabelled") {
        const offered = new Set([400, 700]);
        if (!requested.every((weight) => offered.has(weight))) {
          return Promise.resolve(new Response("", { status: 400 }));
        }
        return Promise.resolve(
          new Response(
            requested
              .map(
                (weight) =>
                  `@font-face { font-weight: ${weight}; src: url(https://fonts.gstatic.com/s/lato/latin-${weight}.woff2) format('woff2'); }\n`,
              )
              .join(""),
          ),
        );
      }
      if (family === "FlakyVar") {
        if (requested.length > 1) {
          return Promise.resolve(new Response("", { status: 503 }));
        }
        return Promise.resolve(
          new Response(googleFaces(400, "https://fonts.gstatic.com/s/flaky/latin-400.woff2")),
        );
      }
      return Promise.resolve(new Response("", { status: 400 }));
    }
    if (
      url === "https://fonts.gstatic.com/s/inter/latin.woff2" ||
      url === "https://fonts.gstatic.com/s/lato/latin-400.woff2" ||
      url === "https://fonts.gstatic.com/s/lato/latin-500.woff2" ||
      url === "https://fonts.gstatic.com/s/semionly/latin-400.woff2" ||
      url === "https://fonts.gstatic.com/s/displayone/latin-400.woff2" ||
      url === "https://fonts.gstatic.com/s/flaky/latin-400.woff2" ||
      url === "https://fonts.bunny.net/lato/files/lato-latin-400-normal.woff2" ||
      url === "https://fonts.bunny.net/bunny-single/files/bunny-single-latin-400-normal.woff2" ||
      url === "https://fonts.bunny.net/bunny-flaky/files/bunny-flaky-latin-400-normal.woff2"
    ) {
      return Promise.resolve(new Response(FONT_BYTES));
    }
    if (
      url === "https://fonts.gstatic.com/s/lato/latin-700.woff2" ||
      url === "https://fonts.gstatic.com/s/semionly/latin-600.woff2" ||
      url === "https://fonts.bunny.net/lato/files/lato-latin-700-normal.woff2"
    ) {
      return Promise.resolve(new Response(BOLD_FONT_BYTES));
    }
    if (url === "https://fonts.bunny.net/bunny-flaky/files/bunny-flaky-latin-700-normal.woff2") {
      return Promise.resolve(new Response("", { status: 503 }));
    }
    if (url.startsWith("https://fonts.bunny.net/")) {
      return Promise.resolve(new Response("", { status: 404 }));
    }
    return Promise.resolve(new Response("", { status: 400 }));
  };

const asked: Array<string> = [];
/** What the library counted, as PostHog would get it. */
const recorded: Array<{ event: string; properties: unknown }> = [];
const TestLayer = ThemeLibraryLive.pipe(
  Layer.provideMerge(ThemeLibraryRepositoryLive),
  Layer.provide(
    Layer.succeed(AnalyticsService, {
      record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
      flush: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.effect(ThemeWorkshop, makeThemeWorkshop({ fetch: fakeFonts(asked) })).pipe(
      Layer.provide(
        // The browser answers thumbnails (scaled-down shots) only.
        Layer.mock(PagePreview)({
          captureViewports: (input) =>
            input.scale !== undefined && input.scale < 1
              ? Effect.succeed([{ png: THUMBNAIL_PNG, attributes: {}, consoleMessages: [] }])
              : Effect.fail(new PagePreviewBrowserError({ reason: "no browser in tests" })),
        }),
      ),
    ),
  ),
  Layer.provide(ServerEnvironment.layerTest()),
  Layer.provideMerge(SqlitePersistenceMemory),
);

const failure = <A>(effect: Effect.Effect<A, ThemeError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.detail),
  );

it.layer(TestLayer)("ThemeLibrary", (it) => {
  // The shared library also tests fetching the original Dunes content when missing.
  const morning = { ...dunes, colors: { ...dunes.colors, accent: "#663300" } };
  it.effect("rejects a deletion approved before a rename even if the old name is restored", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({ manifest: morning, name: "Morning" });
      yield* library.rename({ entryId: saved.entryId, name: "Sunrise" });
      const current = yield* library.rename({ entryId: saved.entryId, name: saved.name });

      const reason = yield* failure(
        library.delete({ entryId: saved.entryId }, { ...saved, kind: "library" }),
      );

      assert.match(reason, /changed/);
      assert.deepStrictEqual(
        (yield* library.snapshot).entries.find((entry) => entry.entryId === saved.entryId),
        current,
      );
    }),
  );

  it.effect("leaves the theme intact if the deletion summary cannot be read", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const repo = yield* ThemeLibraryRepository;
      const saved = yield* library.save({ manifest: morning, name: "Daybreak" });
      const read = vi
        .spyOn(repo, "getSummary")
        .mockReturnValueOnce(
          Effect.fail(
            new ThemeLibraryRepositoryError({ operation: "getSummary", cause: "unavailable" }),
          ),
        );
      try {
        yield* failure(library.delete({ entryId: saved.entryId }, { ...saved, kind: "library" }));

        assert.deepStrictEqual(
          (yield* library.snapshot).entries.find((entry) => entry.entryId === saved.entryId),
          saved,
        );
      } finally {
        read.mockRestore();
      }
    }),
  );

  it.effect("deletes only the confirmed copy even with identical content and names", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({ manifest: morning, name: "First light" });
      const copy = yield* library.save({ manifest: morning, name: saved.name });

      const deleted = yield* library.delete(
        { entryId: saved.entryId },
        { ...saved, kind: "library" },
      );

      assert.isTrue(deleted.deleted);
      assert.deepStrictEqual(
        (yield* library.snapshot).entries.find((entry) => entry.entryId === copy.entryId),
        copy,
      );
    }),
  );

  it.effect("gives an entry a later version of its theme, keeping its id and name", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const offer = { threadId: "thread-7", pageId: "page-3" };
      // Colors of its own: content is stored once per hash, whoever saved it first.
      const offered: ThemeManifest = {
        ...aurora,
        colors: { ...aurora.colors, accent: "#41d0a8" },
        createdBy: { kind: "agent", threadId: "thread-7", offer },
      };
      const first = yield* library.save({ manifest: offered, name: "My night" });
      assert.strictEqual(first.offerKey, "thread-7/page-3");
      // The same content offered in another chat is stored once, but its entry keeps its own offer.
      const elsewhere = yield* library.save({
        manifest: {
          ...offered,
          createdBy: { kind: "agent", offer: { threadId: "t-9", pageId: "p-1" } },
        },
      });
      assert.strictEqual(elsewhere.hash, first.hash);
      assert.strictEqual(elsewhere.offerKey, "t-9/p-1");
      const later: ThemeManifest = { ...offered, colors: { ...aurora.colors, accent: "#5fb3ff" } };
      const updated = yield* library.replace({ entryId: first.entryId, manifest: later });
      assert.strictEqual(updated.entryId, first.entryId);
      assert.strictEqual(updated.name, "My night");
      assert.strictEqual(updated.hash, yield* Effect.promise(() => themeContentHash(later)));
      assert.strictEqual(updated.accent, "#5fb3ff");
      assert.strictEqual(updated.offerKey, "thread-7/page-3");
      assert.isAbove(updated.revision, first.revision);
      assert.deepInclude(recorded.at(-1), { event: "theme.saved" });
      // The same content again changes nothing; a deleted entry isn't brought back this way.
      const again = yield* library.replace({ entryId: first.entryId, manifest: later });
      assert.strictEqual(again.revision, updated.revision);
      yield* library.delete({ entryId: first.entryId });
      const refused = yield* failure(
        library.replace({ entryId: first.entryId, manifest: offered }),
      );
      assert.match(refused, /deleted/);
      // An entry an older build kept without its offer learns it from the version that updates it.
      const unmarked = yield* library.save({
        manifest: { ...offered, createdBy: { kind: "agent" } },
      });
      assert.isNull(unmarked.offerKey);
      const filled = yield* library.replace({ entryId: unmarked.entryId, manifest: later });
      assert.strictEqual(filled.offerKey, "thread-7/page-3");
    }),
  );

  it.effect("keeps one shared pick, above any a device saw, merged by revision order", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      assert.isNull((yield* library.snapshot).pick);
      const dark = yield* library.pick({ theme: { kind: "builtin", id: "dark" }, atLeast: 0 });
      assert.strictEqual(dark.revisedBy, "env-test");
      // The same theme, already above what the device saw: nothing changes.
      const again = yield* library.pick({
        theme: { kind: "builtin", id: "dark" },
        atLeast: dark.revision - 1,
      });
      assert.deepStrictEqual(again, dark);
      // A device that saw revision 50 elsewhere: its pick lands above it.
      const light = yield* library.pick({ theme: { kind: "builtin", id: "light" }, atLeast: 50 });
      assert.strictEqual(light.revision, 51);
      // Another computer's: an older pick changes nothing, a newer one wins.
      const older = yield* library.mergePick({
        pick: {
          ...light,
          theme: { kind: "starter", id: "aurora" },
          revision: 40,
          revisedBy: "env-b",
        },
      });
      assert.deepStrictEqual(older, light);
      // A library pick brings its content to a computer that lacks it, checked against its hash.
      const night: ThemeManifest = { ...aurora, colors: { ...aurora.colors, accent: "#7ac4f0" } };
      const hash = yield* Effect.promise(() => themeContentHash(night));
      const theirs = {
        theme: { kind: "library", entryId: "e-9", hash, name: "Night", base: "dark" },
        revision: 60,
        revisedBy: "env-b",
        updatedAt: "2026-11-09T12:00:00.000Z",
      };
      assert.include(
        yield* failure(library.mergePick({ pick: theirs, manifest: dunes })),
        "isn't the content the pick names",
      );
      // The pick arrived first, without content, and the library says so; the
      // same pick sent again with it still stores it.
      assert.deepStrictEqual(yield* library.mergePick({ pick: theirs }), theirs);
      assert.strictEqual((yield* library.snapshot).pickHasContent, false);
      const merged = yield* library.mergePick({ pick: theirs, manifest: night });
      assert.deepStrictEqual(merged, theirs);
      assert.deepInclude(yield* library.snapshot, { pick: theirs, pickHasContent: true });
      assert.deepStrictEqual((yield* library.read({ hash })).manifest, night);
      // The next change here counts on from the pick's revision too.
      const saved = yield* library.save({ manifest: night });
      assert.isAbove(saved.revision, 60);

      // System's pair brings each library side's content, one call each.
      const dawnHash = yield* Effect.promise(() => themeContentHash(dunes));
      const pair = {
        theme: {
          kind: "builtin",
          id: "system",
          light: { kind: "library", entryId: "e-10", hash: dawnHash, name: "Dunes" },
          dark: { kind: "starter", id: "aurora" },
        },
        revision: 70,
        revisedBy: "env-b",
        updatedAt: "2026-11-09T13:00:00.000Z",
      };
      assert.deepStrictEqual(yield* library.mergePick({ pick: pair }), pair);
      assert.strictEqual((yield* library.snapshot).pickHasContent, false);
      yield* library.mergePick({ pick: pair, manifest: dunes });
      assert.deepInclude(yield* library.snapshot, { pick: pair, pickHasContent: true });
    }),
  );

  it.effect("saves a checked theme as a new entry, and refuses one that fails the checks", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({ manifest: aurora, name: "Night" });
      assert.strictEqual(saved.name, "Night");
      assert.strictEqual(saved.base, "dark");
      assert.strictEqual(saved.background, "#0a1029");
      assert.strictEqual(saved.backdropMode, null);
      assert.strictEqual(saved.revisedBy, "env-test");
      assert.isFalse(saved.deleted);
      assert.strictEqual(saved.hash, yield* Effect.promise(() => themeContentHash(aurora)));
      const content = yield* library.read({ hash: saved.hash });
      assert.deepStrictEqual(content.manifest, aurora);

      const before = (yield* library.snapshot).entries.length;
      const detail = yield* failure(
        library.save({
          manifest: { ...aurora, colors: { ...aurora.colors, mutedForeground: "#11182f" } },
        }),
      );
      assert.include(detail, "muted-foreground");
      assert.strictEqual((yield* library.snapshot).entries.length, before);
    }),
  );

  it.effect("embeds a hosted font when saving, from the fonts hosts only", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      asked.length = 0;
      const saved = yield* library.save({
        manifest: { ...aurora, fonts: { ui: { family: "Inter", source: "google" } } },
      });
      const { manifest } = yield* library.read({ hash: saved.hash });
      assert.strictEqual(manifest.fonts?.ui?.data, Buffer.from(FONT_BYTES).toString("base64"));
      // One variable file carries regular through bold.
      assert.deepStrictEqual(manifest.fonts?.ui?.weights, { min: 400, max: 700 });
      assert.deepStrictEqual(
        asked.map((url) => new URL(url).hostname),
        ["fonts.googleapis.com", "fonts.gstatic.com"],
      );

      const missing = yield* failure(
        library.save({
          manifest: { ...aurora, fonts: { mono: { family: "Nope Mono", source: "google" } } },
        }),
      );
      assert.include(missing, '"source": "system"');
    }),
  );

  it.effect("embeds bold alongside static Google and Bunny fonts without silent degradation", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const regular = Buffer.from(FONT_BYTES).toString("base64");
      const bold = Buffer.from(BOLD_FONT_BYTES).toString("base64");

      // Static multi-weight Google font (with non-400 base weight): embeds 500 + 700.
      const staticSaved = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "Lato", source: "google", weight: 500 } },
        },
      });
      const staticManifest = (yield* library.read({ hash: staticSaved.hash })).manifest;
      assert.strictEqual(staticManifest.fonts?.ui?.data, regular);
      assert.isUndefined(staticManifest.fonts?.ui?.weights);
      assert.deepStrictEqual(staticManifest.fonts?.ui?.faces, [{ weight: 700, data: bold }]);

      // Static Google font without 700 falls back to 600 for bold.
      const semiSaved = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "SemiOnly", source: "google" } },
        },
      });
      const semiManifest = (yield* library.read({ hash: semiSaved.hash })).manifest;
      assert.strictEqual(semiManifest.fonts?.ui?.data, regular);
      assert.deepStrictEqual(semiManifest.fonts?.ui?.faces, [{ weight: 600, data: bold }]);

      // Genuinely single-weight Google font still embeds its one weight cleanly.
      const singleSaved = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "DisplayOne", source: "google" } },
        },
      });
      const singleManifest = (yield* library.read({ hash: singleSaved.hash })).manifest;
      assert.strictEqual(singleManifest.fonts?.ui?.data, regular);
      assert.isUndefined(singleManifest.fonts?.ui?.faces);

      // Unlabelled multi-weight Google stylesheet (no subset comments) still embeds both weights.
      const unlabelledSaved = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "Unlabelled", source: "google" } },
        },
      });
      const unlabelledManifest = (yield* library.read({ hash: unlabelledSaved.hash })).manifest;
      assert.strictEqual(unlabelledManifest.fonts?.ui?.data, regular);
      assert.deepStrictEqual(unlabelledManifest.fonts?.ui?.faces, [{ weight: 700, data: bold }]);

      // Transient 503 on multi-weight CSS fails instead of silently dropping bold.
      const flakyError = yield* failure(
        library.save({
          manifest: {
            ...aurora,
            fonts: { ui: { family: "FlakyVar", source: "google" } },
          },
        }),
      );
      assert.include(flakyError, "503");

      // Bunny font embeds 400 + 700 when available, omits faces when 404, fails on 503.
      const bunnySaved = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "Lato", source: "bunny" } },
        },
      });
      const bunnyManifest = (yield* library.read({ hash: bunnySaved.hash })).manifest;
      assert.strictEqual(bunnyManifest.fonts?.ui?.data, regular);
      assert.deepStrictEqual(bunnyManifest.fonts?.ui?.faces, [{ weight: 700, data: bold }]);

      const bunnySingle = yield* library.save({
        manifest: {
          ...aurora,
          fonts: { ui: { family: "Bunny Single", source: "bunny" } },
        },
      });
      const bunnySingleManifest = (yield* library.read({ hash: bunnySingle.hash })).manifest;
      assert.strictEqual(bunnySingleManifest.fonts?.ui?.data, regular);
      assert.isUndefined(bunnySingleManifest.fonts?.ui?.faces);

      const bunnyFlaky = yield* failure(
        library.save({
          manifest: {
            ...aurora,
            fonts: { ui: { family: "Bunny Flaky", source: "bunny" } },
          },
        }),
      );
      assert.include(bunnyFlaky, "503");
    }),
  );

  it.effect("gives every rename, delete and restore a new revision, and keeps the tombstone", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({ manifest: dunes });
      const renamed = yield* library.rename({ entryId: saved.entryId, name: "Sand" });
      assert.strictEqual(renamed.name, "Sand");
      assert.strictEqual(renamed.revision, saved.revision + 1);
      const deleted = yield* library.delete({ entryId: saved.entryId });
      assert.isTrue(deleted.deleted);
      assert.strictEqual(deleted.revision, saved.revision + 2);
      // Deleting a tombstone changes nothing.
      assert.strictEqual(
        (yield* library.delete({ entryId: saved.entryId })).revision,
        deleted.revision,
      );
      const { entries } = yield* library.snapshot;
      assert.isTrue(entries.some((entry) => entry.entryId === saved.entryId && entry.deleted));
      const restored = yield* library.restore({ entryId: saved.entryId });
      assert.isFalse(restored.deleted);
      assert.strictEqual(restored.revision, saved.revision + 3);
    }),
  );

  it.effect("keeps both entries of a duplicated theme when one is deleted", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const first = yield* library.save({ manifest: dunes, name: "Dunes" });
      const copy = yield* library.save({ manifest: dunes, name: "Dunes copy" });
      assert.strictEqual(copy.hash, first.hash);
      assert.notStrictEqual(copy.entryId, first.entryId);
      yield* library.delete({ entryId: first.entryId });
      const { entries } = yield* library.snapshot;
      const kept = entries.find((entry) => entry.entryId === copy.entryId);
      assert.isFalse(kept?.deleted);
      assert.strictEqual((yield* library.read({ hash: copy.hash })).manifest.name, "Dunes");
    }),
  );

  it.effect("counts a save and a delete made here, never the theme's name; a merge isn't", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      recorded.length = 0;
      // Content no other test saved, so its first save is not a copy.
      const imported = {
        ...dunes,
        colors: { ...dunes.colors, accent: "#a8472a" },
        createdBy: { kind: "imported" as const },
      };
      const first = yield* library.save({ manifest: imported, name: "Mine" });
      yield* library.save({ manifest: imported, name: "Mine copy" });
      yield* library.delete({ entryId: first.entryId });
      // A delete of a theme already deleted counts nothing.
      yield* library.delete({ entryId: first.entryId });
      const theme = { origin: "imported", base: "light", art: "none", customFonts: false };
      assert.deepStrictEqual(recorded, [
        { event: "theme.saved", properties: { ...theme, copy: false } },
        { event: "theme.saved", properties: { ...theme, copy: true } },
        { event: "theme.deleted", properties: theme },
      ]);
      // Another computer's entry: that computer counted it.
      const elsewhere = yield* Effect.promise(() => themeContentHash(aurora));
      yield* library.merge({
        entry: {
          entryId: "from-elsewhere",
          name: "Elsewhere",
          hash: elsewhere,
          revision: 99,
          revisedBy: "env-other",
          deleted: false,
          createdAt: "2026-11-06T00:00:00.000Z",
          updatedAt: "2026-11-06T00:00:00.000Z",
        },
        manifest: aurora,
      });
      assert.strictEqual(recorded.length, 3);
    }),
  );

  it.effect("takes a newer computer's theme with a field it doesn't know, and keeps it", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      // Through the wire as the RPC decodes it, then merged.
      const manifest = { ...dunes, name: "From later", soundscape: { kind: "rain" } };
      const hash = yield* Effect.promise(() => themeContentHash(manifest));
      const input = yield* Schema.decodeUnknownEffect(ThemeMergeInput)({
        entry: {
          entryId: "from-a-newer-build",
          name: "From later",
          hash,
          revision: 7,
          revisedBy: "env-newer",
          deleted: false,
          createdAt: "2026-11-09T00:00:00.000Z",
          updatedAt: "2026-11-09T00:00:00.000Z",
        },
        manifest,
      });
      const merged = yield* library.merge(input);
      assert.strictEqual(merged.hash, hash);
      const stored = (yield* library.read({ hash })).manifest as Record<string, unknown>;
      assert.deepStrictEqual(stored["soundscape"], { kind: "rain" });
    }),
  );

  it.effect("merges by revision: the newer copy wins, an older one changes nothing", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({ manifest: aurora, name: "Mine" });
      const theirs: ThemeEntry = {
        entryId: saved.entryId,
        name: saved.name,
        hash: saved.hash,
        revision: saved.revision,
        revisedBy: saved.revisedBy,
        deleted: saved.deleted,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      };
      const older = yield* library.merge({
        entry: { ...theirs, name: "Older", revision: saved.revision - 1, revisedBy: "env-other" },
      });
      assert.strictEqual(older.name, "Mine");
      const newer = yield* library.merge({
        entry: { ...theirs, name: "Theirs", revision: saved.revision + 40, revisedBy: "env-other" },
      });
      assert.strictEqual(newer.name, "Theirs");
      assert.strictEqual(newer.revisedBy, "env-other");
      // The chat offer it was kept from comes along, and an older build that doesn't send it can't drop it.
      const offered = yield* library.merge({
        entry: {
          ...theirs,
          revision: saved.revision + 41,
          revisedBy: "env-other",
          offerKey: "t/p",
        },
      });
      assert.strictEqual(offered.offerKey, "t/p");
      const fromOlder = yield* library.merge({
        entry: { ...theirs, name: "Theirs", revision: saved.revision + 42, revisedBy: "env-old" },
      });
      assert.strictEqual(fromOlder.offerKey, "t/p");
      // The next change here counts on from the highest revision it has seen.
      const renamed = yield* library.rename({ entryId: saved.entryId, name: "Ours again" });
      assert.strictEqual(renamed.revision, saved.revision + 43);
      assert.strictEqual(renamed.revisedBy, "env-test");
    }),
  );

  it.effect(
    "merges a new entry only with its content, and only content that matches its hash",
    () =>
      Effect.gen(function* () {
        const library = yield* ThemeLibrary;
        const night: ThemeManifest = {
          ...aurora,
          name: "Night",
          colors: { ...aurora.colors, accent: "#5fb3ff", accentForeground: "#04121f" },
        };
        const hash = yield* Effect.promise(() => themeContentHash(night));
        const entry: ThemeEntry = {
          entryId: "8a3e4b1c-0d2f-4e5a-9b6c-7d8e9f0a1b2c",
          name: "Night",
          hash,
          revision: 3,
          revisedBy: "env-other",
          deleted: false,
          createdAt: "2026-11-05T10:00:00.000Z",
          updatedAt: "2026-11-05T10:00:00.000Z",
        };
        assert.include(yield* failure(library.merge({ entry })), "doesn't have");
        assert.include(
          yield* failure(library.merge({ entry, manifest: dunes })),
          "isn't the content the entry names",
        );
        const merged = yield* library.merge({ entry, manifest: night });
        assert.strictEqual(merged.entryId, entry.entryId);
        assert.strictEqual(merged.revisedBy, "env-other");
        assert.deepStrictEqual((yield* library.read({ hash })).manifest, night);
      }),
  );

  it.effect("gives a theme with art its thumbnail once it is saved", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const saved = yield* library.save({
        manifest: {
          ...aurora,
          name: "Aurora live",
          glass: { frame: 0.6, list: 0.7, column: 0.85, composer: 0.85, blur: 16 },
          backdrop: { mode: "grid", maxFps: 24, script: "threadlines.backdrop({ mode: 'grid' })" },
        },
      });
      assert.strictEqual(saved.backdropMode, "grid");
      // Made in the background, after the save answered.
      yield* TestClock.adjust(Duration.millis(10));
      const { entries } = yield* library.snapshot;
      const entry = entries.find((candidate) => candidate.entryId === saved.entryId);
      assert.strictEqual(entry?.thumbnail, `data:image/png;base64,${THUMBNAIL_PNG}`);
    }),
  );

  it.effect("tells subscribers about every change", () =>
    Effect.gen(function* () {
      const library = yield* ThemeLibrary;
      const before = (yield* library.snapshot).entries.length;
      const watching = yield* library.changes.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.millis(200));
      yield* library.save({ manifest: aurora, name: "Watched" });
      yield* TestClock.adjust(Duration.millis(200));
      const [first, second] = yield* Fiber.join(watching);
      assert.strictEqual(first?.entries.length, before);
      assert.isTrue(second?.entries.some((entry) => entry.name === "Watched"));
    }),
  );
});

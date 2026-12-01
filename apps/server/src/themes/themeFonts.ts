/**
 * Embedding a theme's fonts (docs/design/custom-themes.md, "What a theme
 * is"). An agent names a family from Google Fonts or Bunny Fonts; the server
 * downloads its latin woff2 once, when the theme is first saved or shown, and
 * puts the bytes in the file, so a theme never fetches anything when it is
 * used. Only the fonts hosts are ever asked, on every hop.
 */
import {
  THEME_MAX_FONT_BYTES,
  ThemeError,
  type ThemeFont,
  type ThemeFontFace,
  type ThemeManifest,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { DownloadFetch } from "../provider/managedRuntime/VerifiedDownload.ts";

const isThemeError = Schema.is(ThemeError);

/** Every host a font download may reach, redirects included. */
export const THEME_FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "fonts.bunny.net"];

const FONT_TIMEOUT_MS = 10_000;
// CJK families list ~120 unicode-range slices per weight (~340 KB for three weights).
const CSS_MAX_BYTES = 1024 * 1024;
// Google Fonts picks the font format by browser; this one gets woff2.
const WOFF2_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const FAMILY_NAME = /^[A-Za-z0-9][A-Za-z0-9 ]{0,79}$/;
const HOST_LABEL = { google: "Google Fonts", bunny: "Bunny Fonts" } as const;

type HostedSource = keyof typeof HOST_LABEL;

/** Google Fonts' stylesheet that names a family's files at the given weights. */
export function googleFontCssUrl(family: string, weights: ReadonlyArray<number>): string {
  return `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replaceAll("%20", "+")}:wght@${weights.join(";")}&display=swap`;
}

/**
 * Bunny Fonts' latin woff2 for a family at one weight. Its stylesheets now
 * point at another CDN, so the file is asked for on Bunny's own host, where
 * it lives under this path.
 */
export function bunnyFontFileUrl(family: string, weight: number): string {
  const slug = family.toLowerCase().replaceAll(" ", "-");
  return `https://fonts.bunny.net/${slug}/files/${slug}-latin-${weight}-normal.woff2`;
}

/** One `@font-face` entry parsed from a Google Fonts stylesheet's latin subset. */
export interface LatinWoff2Face {
  readonly url: string;
  readonly minWeight: number | null;
  readonly maxWeight: number | null;
}

/**
 * The latin subset's woff2 faces in a font stylesheet, one per `@font-face`
 * block marked `/* latin *\/`, or the only block when the host marks none.
 * Empty when there is none, or when any points anywhere but the fonts hosts.
 */
export function latinWoff2Faces(css: string): Array<LatinWoff2Face> {
  const blocks = Array.from(
    css.matchAll(/(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/g),
    (match) => ({ subset: match[1], body: match[2] ?? "" }),
  );
  const latin = blocks.filter((entry) => entry.subset === "latin");
  const chosen =
    latin.length > 0
      ? latin
      : blocks.length > 0 && blocks.every((entry) => entry.subset === undefined)
        ? blocks
        : [];
  const faces: Array<LatinWoff2Face> = [];
  for (const block of chosen) {
    const url = block.body.match(/url\(\s*['"]?(https:\/\/[^'")\s]+\.woff2)['"]?\s*\)/)?.[1];
    if (url === undefined || !THEME_FONT_HOSTS.includes(new URL(url).hostname)) return [];
    const weightMatch = block.body.match(/font-weight\s*:\s*(\d+)(?:\s+(\d+))?/);
    const first = weightMatch?.[1] === undefined ? null : Number(weightMatch[1]);
    const second = weightMatch?.[2] === undefined ? first : Number(weightMatch[2]);
    faces.push({
      url,
      minWeight: first !== null && second !== null ? Math.min(first, second) : null,
      maxWeight: first !== null && second !== null ? Math.max(first, second) : null,
    });
  }
  return faces;
}

/**
 * The latin subset's woff2 URLs in a font stylesheet, in stylesheet order.
 * Empty when there is none, or when any points anywhere but the fonts hosts.
 */
export function latinWoff2Urls(css: string): Array<string> {
  return latinWoff2Faces(css).map((face) => face.url);
}

const fontError = (font: ThemeFont, reason: string) =>
  new ThemeError({
    detail: `Couldn't get the font "${font.family}" from ${HOST_LABEL[font.source as HostedSource] ?? font.source}: ${reason}. Check the family name and weight, or use a font the computer already has: { "family": "ui-monospace, Menlo, monospace", "source": "system" } (or "system-ui, sans-serif" for text).`,
  });

/** Reads a response body, refusing one larger than `maxBytes`. */
export async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const isWoff2 = (bytes: Uint8Array) =>
  bytes.length > 4 && String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) === "wOF2";

/** A downloaded font: its latin woff2, base64, and its weight range or extra static faces. */
export interface ThemeFontFile {
  readonly data: string;
  readonly weights?: { readonly min: number; readonly max: number };
  readonly faces?: ReadonlyArray<ThemeFontFace>;
}

/** The weights a variable font is asked for: the app's regular and bold, and the theme's own. */
const spreadWeights = (weight: number) =>
  [...new Set([400, weight, 700])].toSorted((first, second) => first - second);

/**
 * Candidate Google Fonts weight lists in preference order: regular through bold
 * first, then narrower pairs if a family lacks 400 or 700, and the requested
 * weight alone only for genuinely single-weight families.
 */
function googleWeightAttempts(weight: number): Array<Array<number>> {
  const attempts: Array<Array<number>> = [];
  const add = (weights: ReadonlyArray<number>) => {
    const sorted = [...new Set(weights)].toSorted((first, second) => first - second);
    const key = sorted.join(",");
    if (!attempts.some((existing) => existing.join(",") === key)) {
      attempts.push(sorted);
    }
  };
  add(spreadWeights(weight));
  if (weight !== 400 && weight < 700) add([weight, 700]);
  if (weight < 600) add([weight, 600]);
  if (weight > 400) add([400, weight]);
  add([weight]);
  return attempts;
}

/** Bold weights to try alongside a static face whose weight is below 700. */
const boldCandidates = (weight: number): ReadonlyArray<number> =>
  weight < 600 ? [700, 600] : weight < 700 ? [700] : [];

/**
 * Downloads one hosted font's latin woff2. From Google, a variable family
 * answers several weights with one file, which then carries them all; a
 * static family (from Google or Bunny) embeds the requested weight plus a bold
 * weight (700, or 600 if the family has no 700) so bold text keeps its weight.
 */
const downloadFont = (fetch: DownloadFetch, font: ThemeFont & { source: HostedSource }) =>
  Effect.tryPromise({
    try: async (signal): Promise<ThemeFontFile> => {
      const timeout = AbortSignal.timeout(FONT_TIMEOUT_MS);
      const init = {
        headers: { "User-Agent": WOFF2_USER_AGENT, Accept: "text/css,*/*;q=0.1" },
        signal: AbortSignal.any([signal, timeout]),
      };
      const weight = font.weight ?? 400;
      const listedFaces = async (weights: ReadonlyArray<number>) => {
        const cssResponse = await fetch(googleFontCssUrl(font.family, weights), init);
        if (!cssResponse.ok) return { status: cssResponse.status, faces: [] };
        const cssBytes = await readCapped(cssResponse, CSS_MAX_BYTES);
        const faces = cssBytes === null ? [] : latinWoff2Faces(new TextDecoder().decode(cssBytes));
        return { status: cssResponse.status, faces };
      };
      const downloadBytes = async (
        url: string,
        requestedWeight: number,
        maxBytes: number,
        allowNotFound = false,
      ): Promise<Uint8Array | null> => {
        const fileResponse = await fetch(url, init);
        if (!fileResponse.ok) {
          if (allowNotFound && fileResponse.status === 404) return null;
          throw fontError(
            font,
            fileResponse.status === 404
              ? `it has no such family at weight ${requestedWeight}`
              : `the font file answered ${fileResponse.status}`,
          );
        }
        const bytes = await readCapped(fileResponse, maxBytes);
        if (bytes === null) {
          throw fontError(font, `the font is larger than ${THEME_MAX_FONT_BYTES / 1024} KB`);
        }
        if (!isWoff2(bytes))
          throw fontError(font, "the host sent something that isn't a woff2 font");
        return bytes;
      };

      if (font.source === "bunny") {
        const primaryBytes = await downloadBytes(
          bunnyFontFileUrl(font.family, weight),
          weight,
          THEME_MAX_FONT_BYTES,
        );
        if (primaryBytes === null) {
          throw fontError(font, `it has no such family at weight ${weight}`);
        }
        const extraFaces: Array<ThemeFontFace> = [];
        for (const candidate of boldCandidates(weight)) {
          const boldBytes = await downloadBytes(
            bunnyFontFileUrl(font.family, candidate),
            candidate,
            THEME_MAX_FONT_BYTES - primaryBytes.byteLength,
            true,
          );
          if (boldBytes !== null) {
            extraFaces.push({
              weight: candidate,
              data: Buffer.from(boldBytes).toString("base64"),
            });
            break;
          }
        }
        return {
          data: Buffer.from(primaryBytes).toString("base64"),
          ...(extraFaces.length > 0 ? { faces: extraFaces } : {}),
        };
      }

      for (const weights of googleWeightAttempts(weight)) {
        const listed = await listedFaces(weights);
        if (listed.status !== 200) {
          // Only 400/404 means the family doesn't offer one of these weights;
          // transient host errors must fail instead of silently dropping bold.
          if (listed.status === 400 || listed.status === 404) continue;
          throw fontError(font, `the font host answered ${listed.status}`);
        }
        const first = listed.faces[0];
        if (first === undefined) {
          throw fontError(font, "the host lists no latin woff2 file for it");
        }
        // Variable font: either one ranged @font-face, or one file shared across all requested weights.
        if (
          listed.faces.length === 1 &&
          first.minWeight !== null &&
          first.maxWeight !== null &&
          first.minWeight < first.maxWeight
        ) {
          const bytes = await downloadBytes(first.url, weight, THEME_MAX_FONT_BYTES);
          return {
            data: Buffer.from(bytes!).toString("base64"),
            weights: { min: first.minWeight, max: first.maxWeight },
          };
        }
        if (
          weights.length > 1 &&
          listed.faces.length === weights.length &&
          listed.faces.every((face) => face.url === first.url)
        ) {
          const bytes = await downloadBytes(first.url, weight, THEME_MAX_FONT_BYTES);
          return {
            data: Buffer.from(bytes!).toString("base64"),
            weights: { min: weights[0] ?? weight, max: weights.at(-1) ?? weight },
          };
        }
        // Static font: pick the requested weight plus the boldest available weight above it.
        const primaryFace =
          listed.faces.find((face) => face.minWeight === weight && face.maxWeight === weight) ??
          (weights.length === 1 && listed.faces.length === 1 ? first : undefined);
        if (primaryFace === undefined) {
          throw fontError(font, "the host lists no latin woff2 file for it");
        }
        const boldFace =
          weight < 700
            ? boldCandidates(weight)
                .map((candidate) =>
                  listed.faces.find(
                    (face) =>
                      face.minWeight === candidate &&
                      face.maxWeight === candidate &&
                      face.url !== primaryFace.url,
                  ),
                )
                .find((face) => face !== undefined)
            : undefined;
        const primaryBytes = await downloadBytes(primaryFace.url, weight, THEME_MAX_FONT_BYTES);
        if (boldFace === undefined || boldFace.maxWeight === null) {
          return { data: Buffer.from(primaryBytes!).toString("base64") };
        }
        const boldBytes = await downloadBytes(
          boldFace.url,
          boldFace.maxWeight,
          THEME_MAX_FONT_BYTES - primaryBytes!.byteLength,
        );
        return {
          data: Buffer.from(primaryBytes!).toString("base64"),
          faces: [
            {
              weight: boldFace.maxWeight,
              data: Buffer.from(boldBytes!).toString("base64"),
            },
          ],
        };
      }

      throw fontError(font, `it has no such family at weight ${weight}`);
    },
    catch: (cause) =>
      isThemeError(cause)
        ? cause
        : fontError(
            font,
            cause instanceof Error && cause.name === "TimeoutError"
              ? `it took longer than ${FONT_TIMEOUT_MS / 1000} seconds`
              : cause instanceof Error
                ? cause.message
                : String(cause),
          ),
  });

/** Downloaded fonts by source, family and weight, so previews don't fetch the same file again. */
export interface ThemeFontCache {
  readonly get: (key: string) => ThemeFontFile | undefined;
  readonly set: (key: string, file: ThemeFontFile) => void;
}

/** A small cache that keeps the last `size` fonts. */
export function makeThemeFontCache(size = 12): ThemeFontCache {
  const entries = new Map<string, ThemeFontFile>();
  return {
    get: (key) => entries.get(key),
    set: (key, file) => {
      entries.delete(key);
      entries.set(key, file);
      while (entries.size > size) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}

const isHosted = (font: ThemeFont): font is ThemeFont & { source: HostedSource } =>
  font.source === "google" || font.source === "bunny";

/**
 * The manifest with every hosted font it names downloaded and embedded
 * (`data`). Fonts that already carry data, and system fonts, are left as
 * they are. Fails with a ThemeError that suggests a system font.
 */
export const embedThemeFonts = Effect.fn("themeFonts.embed")(function* (input: {
  readonly manifest: ThemeManifest;
  readonly fetch: DownloadFetch;
  readonly cache?: ThemeFontCache | undefined;
}) {
  const { manifest } = input;
  const fonts = manifest.fonts;
  if (fonts === undefined) return manifest;
  const embed = (font: ThemeFont | undefined) =>
    Effect.gen(function* () {
      if (font === undefined || font.data !== undefined || !isHosted(font)) return font;
      if (!FAMILY_NAME.test(font.family)) {
        return yield* fontError(
          font,
          'name one family, in letters, digits and spaces (like "IBM Plex Mono")',
        );
      }
      const key = `${font.source}:${font.family.toLowerCase()}:${font.weight ?? 400}`;
      const cached = input.cache?.get(key);
      const file = cached ?? (yield* downloadFont(input.fetch, font));
      if (cached === undefined) input.cache?.set(key, file);
      return { ...font, ...file };
    });
  const [ui, mono] = yield* Effect.all([embed(fonts.ui), embed(fonts.mono)], {
    concurrency: 2,
  });
  // `fonts` spread first: a slot a newer build added rides along untouched.
  const { ui: _ui, mono: _mono, ...others } = fonts;
  return {
    ...manifest,
    fonts: {
      ...others,
      ...(ui !== undefined ? { ui } : {}),
      ...(mono !== undefined ? { mono } : {}),
    },
  };
});

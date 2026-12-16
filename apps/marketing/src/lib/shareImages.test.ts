import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { AGENTS } from "./agents";
import {
  agentShareCard,
  GAMES_GUIDE_CARD,
  SHARE_CARDS,
  SHARE_IMAGE_MAX_BYTES,
  SHARE_IMAGE_SIZE,
  shareImage,
} from "./shareImages";

const publicFile = (file: string) =>
  fileURLToPath(new URL(`../../public/${file}`, import.meta.url));

/** A PNG's width and height, from its header. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("share images", () => {
  it("has a rendered picture for every card, at 2x and under the size cap", () => {
    // A new agent fails here until `vp run marketing:share-images` has drawn its card.
    expect(SHARE_CARDS.map((card) => card.id)).toEqual([
      "main",
      "vibe-coding-video-games",
      ...AGENTS.map((a) => a.slug),
    ]);
    for (const card of SHARE_CARDS) {
      const path = publicFile(card.file);
      expect(existsSync(path), `${card.file} is missing`).toBe(true);
      const bytes = readFileSync(path);
      expect(pngSize(bytes), card.file).toEqual(SHARE_IMAGE_SIZE);
      expect(bytes.length, card.file).toBeLessThanOrEqual(SHARE_IMAGE_MAX_BYTES);
    }
  });

  it("uses a guide card even without a corresponding agent page", () => {
    expect(shareImage(GAMES_GUIDE_CARD).path).toMatch(
      /^\/og\/vibe-coding-video-games\.png\?v=\d+$/,
    );
    expect(GAMES_GUIDE_CARD.focus).toEqual(["claude-code", "codex"]);
  });

  it("gives each agent page its own picture and keeps the main card as default", () => {
    const claude = AGENTS.find((agent) => agent.slug === "claude-code")!;
    const card = agentShareCard(claude);
    expect(card.headline).toBe(claude.headline);
    expect(card.line).toBe("Free, open-source desktop app for eight agents.");
    expect(shareImage(card).path).toMatch(/^\/og\/claude-code\.png\?v=\d+$/);
    expect(shareImage(SHARE_CARDS[0]!).path).toMatch(/^\/og\.png\?v=\d+$/);
  });
});

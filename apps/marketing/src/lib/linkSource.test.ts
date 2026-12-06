import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import { linkSource, withoutLinkSource } from "./linkSource";

describe("linkSource", () => {
  it("reads our ref tag first, then a utm_source tag", () => {
    expect(linkSource(new URL("https://www.threadlines.dev/download?ref=X"))).toBe("x");
    expect(linkSource(new URL("https://www.threadlines.dev/?utm_source=newsletter"))).toBe(
      "newsletter",
    );
    expect(linkSource(new URL("https://www.threadlines.dev/?ref=readme&utm_source=x"))).toBe(
      "readme",
    );
    expect(linkSource(new URL("https://www.threadlines.dev/?ref=%20"))).toBeNull();
  });

  it("drops source tags and keeps everything else", () => {
    const url = new URL(
      "https://www.threadlines.dev/compare?ref=x&utm_source=a&utm_medium=b&tab=2#faq",
    );
    expect(withoutLinkSource(url).href).toBe("https://www.threadlines.dev/compare?tab=2#faq");
  });

  it("tags every threadlines.dev link in root README.md with ?ref=readme", () => {
    const readme = readFileSync(
      fileURLToPath(new URL("../../../../README.md", import.meta.url)),
      "utf8",
    );
    const urls = readme.match(/https:\/\/(?:www\.)?threadlines\.dev[^\s)"'>]*/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    const untagged = urls.filter((raw) => new URL(raw).searchParams.get("ref") !== "readme");
    expect(untagged).toEqual([]);
  });

  it("forbids transition-all and CSS transition: all across Astro, CSS, and TS marketing files", () => {
    const srcDir = fileURLToPath(new URL("../", import.meta.url));
    const files = (readdirSync(srcDir, { recursive: true }) as string[])
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.(?:astro|css|tsx?)$/.test(file) && !file.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);

    const hits: string[] = [];
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), "utf8");
      if (/\b(?:[\w-]+:)*transition-all\b|\btransition\s*:[^;{}]*\ball\b/i.test(content)) {
        hits.push(file);
      }
    }
    expect(hits).toEqual([]);
  });
});

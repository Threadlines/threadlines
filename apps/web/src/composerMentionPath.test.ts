import { describe, expect, it } from "vite-plus/test";

import {
  restorePluginMentions,
  serializeComposerMentionPath,
  visiblePluginMentions,
} from "./composerMentionPath";

it("shows plugin names and restores their exact marketplace IDs for editing", () => {
  const text = "See [@github](plugin://github@one) and [@github](plugin://github@two)";
  expect(visiblePluginMentions(text)).toBe("See @github and @github");
  expect(restorePluginMentions(text)).toBe(
    'See @"plugin://github@one" and @"plugin://github@two" ',
  );
});

describe("serializeComposerMentionPath", () => {
  it("keeps simple mention paths unquoted", () => {
    expect(serializeComposerMentionPath("src/index.ts")).toBe("src/index.ts");
  });

  it("quotes mention paths containing whitespace", () => {
    expect(serializeComposerMentionPath("docs/My File.md")).toBe('"docs/My File.md"');
  });

  it("escapes quoted mention path content", () => {
    expect(serializeComposerMentionPath('docs/My "File".md')).toBe('"docs/My \\"File\\".md"');
  });
});

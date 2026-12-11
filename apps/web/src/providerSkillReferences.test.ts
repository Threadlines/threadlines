import { describe, expect, it } from "vite-plus/test";
import type { ServerProviderSkill } from "@threadlines/contracts";

import {
  resolveComposerReferences,
  resolveComposerSkillReferences,
} from "./providerSkillReferences";

function skill(name: string, enabled = true): ServerProviderSkill {
  return {
    name,
    path: `/skills/${name}/SKILL.md`,
    enabled,
  };
}

describe("resolveComposerSkillReferences", () => {
  it("resolves an exact plugin separately from matching files, names and skills", () => {
    const plugins = ["one", "two"].map((market) => ({
      id: "github@" + market,
      name: "github",
      enabled: true,
      installed: true,
    }));
    expect(
      resolveComposerReferences(
        'Use @github $review @"plugin://github@two"',
        [skill("review")],
        plugins,
      ),
    ).toEqual({
      text: "Use @github $review [@github](plugin://github@two)",
      references: [{ name: "review", path: "/skills/review/SKILL.md" }],
    });
    expect(resolveComposerReferences('@"plugin://github@two" ', [], [plugins[0]!])).toEqual({
      text: "@github ",
      references: [],
    });
  });

  it("preserves a saved plugin chip while Codex discovery is pending but respects a known empty list", () => {
    const draft = 'Use @"plugin://github@two"';
    expect(resolveComposerReferences(draft, [], undefined).text).toBe(
      "Use [@github](plugin://github@two)",
    );
    expect(resolveComposerReferences(draft, [], []).text).toBe("Use @github");
    expect(resolveComposerReferences('@"plugin://bad)@two" ', [], undefined).text).not.toContain(
      "](",
    );
  });

  it("resolves selected skill markers to provider-native paths", () => {
    expect(
      resolveComposerSkillReferences("Use $skill-creator to help ", [
        skill("skill-creator"),
        skill("unrelated"),
      ]),
    ).toEqual([
      {
        name: "skill-creator",
        path: "/skills/skill-creator/SKILL.md",
      },
    ]);
  });

  it("deduplicates repeated markers and omits unavailable skills", () => {
    expect(
      resolveComposerSkillReferences("$review then use $review and $disabled ", [
        skill("review"),
        skill("disabled", false),
      ]),
    ).toEqual([{ name: "review", path: "/skills/review/SKILL.md" }]);
  });
});

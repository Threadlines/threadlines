/** Natural-language searches must identify the right chat approval and its scope. */
import { describe, expect, it } from "vite-plus/test";

import { planGuide, renderGuide } from "./appGuide.ts";

describe("theme actions in app_guide", () => {
  it("finds the separate, cross-computer Delete card by the user's wording", () => {
    const plan = planGuide({ query: "delete a saved theme" });

    const answer = renderGuide(plan, { computerName: "Desk" });

    expect(answer).toContain('place "appearance.themes"');
    expect(answer).toContain("deleteSavedTheme");
    expect(answer).toContain("across computers");
    expect(answer).toContain("Delete");
  });

  it("explains the System pair without directing the agent to delete the old themes", () => {
    const plan = planGuide({ topic: "themes" });

    const answer = renderGuide(plan, { computerName: "Desk" });

    expect(answer).toContain('{"light":"Meadow","dark":"Aurora"}');
    expect(answer).toContain("keeps the previous themes");
    expect(answer).toContain("one action per card");
  });
});

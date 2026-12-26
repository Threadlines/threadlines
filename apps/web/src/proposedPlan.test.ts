import { describe, expect, it } from "vite-plus/test";

import { buildCollapsedProposedPlanPreviewMarkdown } from "./proposedPlan";

describe("buildCollapsedProposedPlanPreviewMarkdown", () => {
  it("drops the redundant title heading and preserves the following markdown lines", () => {
    expect(
      buildCollapsedProposedPlanPreviewMarkdown(
        "# Integrate RPC\n\n## Summary\n\n- step 1\n- step 2",
        {
          maxLines: 4,
        },
      ),
    ).toBe("- step 1\n- step 2");
  });

  it("appends an overflow marker when the preview truncates remaining content", () => {
    expect(
      buildCollapsedProposedPlanPreviewMarkdown("# Integrate RPC\n\n- step 1\n- step 2\n- step 3", {
        maxLines: 2,
      }),
    ).toBe("- step 1\n- step 2\n\n...");
  });

  it("closes an open code fence before the overflow marker when truncating mid-block", () => {
    expect(
      buildCollapsedProposedPlanPreviewMarkdown(
        "# Integrate RPC\n\n```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n\n- follow-up",
        {
          maxLines: 3,
        },
      ),
    ).toBe("```ts\nconst a = 1;\nconst b = 2;\n```\n\n...");
  });

  it("does not add a stray fence when the preview ends on a closed block", () => {
    expect(
      buildCollapsedProposedPlanPreviewMarkdown(
        "# Integrate RPC\n\n```ts\nconst a = 1;\n```\n\n- step 1\n- step 2",
        {
          maxLines: 3,
        },
      ),
    ).toBe("```ts\nconst a = 1;\n```\n\n...");
  });
});

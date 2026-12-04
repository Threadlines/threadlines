import { defineRule } from "@oxlint/plugins";

// Marketing transitions must name the properties they animate, never `all`.
const TRANSITION_ALL = /\b(?:[\w-]+:)*(transition-all)\b|\btransition\s*:[^;{}]*\ball\b/i;

const isMarketingSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return normalized.includes("/apps/marketing/src/") && !/\.test\.tsx?$/.test(normalized);
};

const message =
  "Avoid `transition-all` in `apps/marketing/src`: name the animated CSS properties explicitly.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `transition-all` in `apps/marketing/src`.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      if (TRANSITION_ALL.test(text)) {
        context.report({ node: node as never, message });
      }
    };

    return {
      before() {
        active = isMarketingSource(context.filename);
      },
      Literal(node) {
        if (typeof node.value === "string") checkText(node, node.value);
      },
      TemplateElement(node) {
        checkText(node, node.value.raw);
      },
    };
  },
});

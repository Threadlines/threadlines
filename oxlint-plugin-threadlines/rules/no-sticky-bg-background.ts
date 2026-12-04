import { defineRule } from "@oxlint/plugins";

// Under custom themes with glass enabled, `--background` becomes translucent
// so scrolling content bleeds through sticky headers. Sticky surfaces that must
// hide content beneath them use `--surface-solid` (`bg-[var(--surface-solid)]`
// or `surface-group-solid`).
const HAS_STICKY = /\b(?:[\w-]+:)*sticky\b/;
const HAS_BG_BACKGROUND = /\b(?:[\w-]+:)*bg-background(?:\/[\w.[\]]+)?\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

const message =
  "Do not pair `sticky` with `bg-background`: glass themes make `--background` translucent, so scrolling content shows through. Use `bg-[var(--surface-solid)]` or `surface-group-solid`.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow pairing `sticky` with `bg-background` in apps/web/src.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      if (HAS_STICKY.test(text) && HAS_BG_BACKGROUND.test(text)) {
        context.report({ node: node as never, message });
      }
    };

    return {
      before() {
        active = isWebSource(context.filename);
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

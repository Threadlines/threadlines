import { defineRule } from "@oxlint/plugins";

// Hover and pressed states of primary fills use the opaque `--primary-hover`
// token, not translucent `bg-primary/90` or `bg-primary/80` (low-alpha surface
// tints such as `bg-primary/10` remain allowed).
const TRANSLUCENT_SOLID_PRIMARY = /\b(?:[\w-]+:)*(bg-primary\/(?:8\d|9\d))\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

const message = (token: string) =>
  `Avoid \`${token}\`: primary button hover and pressed states use the opaque \`bg-primary-hover\` token instead of alpha-faded \`bg-primary\`.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow high-alpha translucent `bg-primary/80..99` utilities in apps/web/src; use `bg-primary-hover`.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      const match = TRANSLUCENT_SOLID_PRIMARY.exec(text);
      if (match?.[1]) {
        context.report({ node: node as never, message: message(match[1]) });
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

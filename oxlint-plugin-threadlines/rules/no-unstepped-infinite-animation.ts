import { defineRule } from "@oxlint/plugins";

// Continuously repainting Tailwind animations peg the GPU on high-refresh
// displays. Duty-cycled indicators use `steps()` or `--loop-fps: 30` in
// index.css instead.
const FORBIDDEN_TOKEN = /\b(?:[\w-]+:)*(animate-(?:pulse|bounce|ping))\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

const message = (token: string) =>
  `Avoid \`${token}\` in web UI: unstepped infinite animations repaint on every display refresh. Use a stepped or \`--loop-fps\` animation from index.css instead.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Tailwind `animate-pulse`, `animate-bounce`, and `animate-ping` utilities in apps/web/src.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      const match = FORBIDDEN_TOKEN.exec(text);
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

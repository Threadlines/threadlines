import { defineRule } from "@oxlint/plugins";

// Secondary text stays opaque `--muted-foreground`; fading it with opacity
// suffixes (`/70`, `/80`) drops contrast below 4.5:1 on dark surfaces.
const FADED_MUTED_FOREGROUND = /\b(?:[\w-]+:)*(text-muted-foreground\/\d+)\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

const message = (token: string) =>
  `Use opaque \`text-muted-foreground\` instead of \`${token}\`: faded muted text falls below 4.5:1 contrast on darker surfaces.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow opacity modifiers on `text-muted-foreground` in apps/web/src so secondary text keeps 4.5:1 contrast.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      const match = FADED_MUTED_FOREGROUND.exec(text);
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

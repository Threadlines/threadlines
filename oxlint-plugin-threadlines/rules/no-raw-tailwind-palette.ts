import { defineRule } from "@oxlint/plugins";

// Hardcoded Tailwind palette scales ignore custom themes and force manual
// dark: pairs. Use semantic tokens (--warning, --success, --destructive,
// --info, --primary, --muted, --chart-1..6) instead.
const RAW_TAILWIND_PALETTE =
  /\b(?:[\w-]+:)*((?:text|bg|border|ring|fill|stroke|from|via|to|decoration|outline|divide|accent)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-(?:50|[1-9]00|950)(?:\/\d+)?)\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

const message = (token: string) =>
  `Avoid raw Tailwind palette class \`${token}\` in \`apps/web/src\`: use semantic theme tokens (\`warning\`/\`warning-foreground\`, \`success\`/\`success-foreground\`, \`destructive\`, \`info\`, \`primary\`, \`muted\`, \`chart-1\`..\`chart-6\`) so light, dark, and custom themes stay consistent.`;

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer semantic theme tokens over raw Tailwind color palette shades in apps/web/src.",
    },
  },
  createOnce(context) {
    let active = false;

    const checkText = (node: unknown, text: string) => {
      if (!active) return;
      const match = RAW_TAILWIND_PALETTE.exec(text);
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

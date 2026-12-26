import { defineRule } from "vite-plus/lint/plugins";

const message =
  "Do not import from `.repos/`. `.repos/effect` is a read-only reference copy of the installed Effect source; import from the installed package instead.";

const isReposSpecifier = (value: unknown): boolean =>
  typeof value === "string" && /(?:^|[\\/])\.repos(?:[\\/]|$)/.test(value);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow importing or re-exporting modules from `.repos/`.",
    },
  },
  createOnce(context) {
    const checkSource = (source: { readonly value?: unknown } | null | undefined) => {
      if (source && isReposSpecifier(source.value)) {
        context.report({ node: source as never, message });
      }
    };

    return {
      ImportDeclaration(node) {
        checkSource(node.source);
      },
      ExportNamedDeclaration(node) {
        checkSource(node.source);
      },
      ExportAllDeclaration(node) {
        checkSource(node.source);
      },
      ImportExpression(node) {
        if (node.source.type === "Literal" && isReposSpecifier(node.source.value)) {
          context.report({ node: node.source, message });
        }
      },
    };
  },
});

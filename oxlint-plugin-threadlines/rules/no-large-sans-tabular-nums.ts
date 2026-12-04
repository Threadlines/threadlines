import { defineRule } from "@oxlint/plugins";

// Schibsted Grotesk's OpenType `tnum` table widens commas, periods, and currency
// symbols to full digit width, which creates awkward gaps ("$2 .72", "766 ,210")
// on large display figures. Keep headline numbers in proportional sans, or pair
// `tabular-nums` with `font-mono` (Cascadia Mono) for aligned data columns.
const LARGE_TEXT = /\b(?:[\w-]+:)*(?:text-(?:lg|[2-9]?xl)|text-\[(?:1[89]|[2-9]\d)px\])\b/;
const TABULAR_NUMS = /\b(?:[\w-]+:)*tabular-nums\b/;
const PROPORTIONAL_NUMS = /\b(?:[\w-]+:)*proportional-nums\b/;
const FONT_MONO = /\b(?:[\w-]+:)*font-mono\b/;
const FONT_SANS = /\b(?:[\w-]+:)*font-sans\b/;

const isWebSource = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return (
    normalized.includes("/apps/web/src/") &&
    !/\.(?:test|browser(?:-harness)?)\.tsx?$/.test(normalized)
  );
};

interface AstNode {
  readonly type: string;
  readonly value?: unknown;
  readonly quasis?: ReadonlyArray<{ readonly value: { readonly raw: string } }>;
  readonly callee?: AstNode;
  readonly name?: string | AstNode;
  readonly arguments?: ReadonlyArray<AstNode>;
  readonly expression?: AstNode;
  readonly openingElement?: {
    readonly attributes?: ReadonlyArray<AstNode>;
  };
}

/** Extracts unconditional static class text from a className value (skipping ternary/logical branches). */
function extractUnconditionalClassText(node: AstNode | undefined): string {
  if (!node) return "";
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && Array.isArray(node.quasis)) {
    return node.quasis.map((q) => q.value.raw).join(" ");
  }
  if (node.type === "JSXExpressionContainer") {
    return extractUnconditionalClassText(node.expression);
  }
  if (
    node.type === "CallExpression" &&
    node.callee?.type === "Identifier" &&
    (node.callee.name === "cn" || node.callee.name === "clsx" || node.callee.name === "twMerge") &&
    Array.isArray(node.arguments)
  ) {
    return node.arguments.map((arg) => extractUnconditionalClassText(arg)).join(" ");
  }
  return "";
}

const message =
  "Avoid `tabular-nums` on large sans-serif text (`text-lg` and up): Schibsted Grotesk widens commas and decimals under `tnum`. Drop `tabular-nums` (or add `proportional-nums`) on standalone headline figures, or pair with `font-mono` for aligned numeric columns.";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Warn when `tabular-nums` applies to large sans-serif text in apps/web/src (Schibsted Grotesk widens punctuation under tnum).",
    },
  },
  createOnce(context) {
    let active = false;
    const stack: Array<{ readonly tabular: boolean; readonly mono: boolean }> = [];
    const reportedNodes = new WeakSet<object>();

    const reportOnce = (node: unknown) => {
      if (!node || typeof node !== "object" || reportedNodes.has(node)) return;
      reportedNodes.add(node);
      context.report({ node: node as never, message });
    };

    const checkStandaloneText = (node: unknown, text: string) => {
      if (!active) return;
      if (
        LARGE_TEXT.test(text) &&
        TABULAR_NUMS.test(text) &&
        !PROPORTIONAL_NUMS.test(text) &&
        !FONT_MONO.test(text)
      ) {
        reportOnce(node);
      }
    };

    return {
      before() {
        active = isWebSource(context.filename);
        stack.length = 0;
      },
      JSXElement(rawNode) {
        if (!active) return;
        const node = rawNode as unknown as AstNode;
        const parent = stack.at(-1) ?? { tabular: false, mono: false };
        const classAttr = node.openingElement?.attributes?.find(
          (attr) =>
            attr.type === "JSXAttribute" &&
            typeof attr.name === "object" &&
            attr.name?.type === "JSXIdentifier" &&
            attr.name.name === "className",
        );
        const classText = extractUnconditionalClassText(classAttr?.value as AstNode | undefined);

        const nextTabular = PROPORTIONAL_NUMS.test(classText)
          ? false
          : TABULAR_NUMS.test(classText)
            ? true
            : parent.tabular;
        const nextMono = FONT_SANS.test(classText)
          ? false
          : FONT_MONO.test(classText)
            ? true
            : parent.mono;

        stack.push({ tabular: nextTabular, mono: nextMono });

        if (LARGE_TEXT.test(classText) && nextTabular && !nextMono) {
          reportOnce(classAttr ?? node.openingElement ?? node);
        }
      },
      "JSXElement:exit"() {
        if (!active) return;
        stack.pop();
      },
      Literal(node) {
        if (typeof node.value === "string") checkStandaloneText(node, node.value);
      },
      TemplateElement(node) {
        checkStandaloneText(node, node.value.raw);
      },
    };
  },
});

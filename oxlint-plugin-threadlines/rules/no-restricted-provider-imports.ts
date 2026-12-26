import { defineRule } from "vite-plus/lint/plugins";

// Provider SDK/stdlib pitfalls that silently break protocol invariants:
// 1. `@muse-code/sdk`'s `MuseClient` facade drops sessionless notifications
//    such as `usage/changed` and cannot pass session MCP servers; use raw
//    Connection/transport bindings instead.
// 2. `node:readline` splits on U+2028/U+2029 and bare `\r` inside JSON strings;
//    Pi RPC framing must split on LF bytes directly.
const isPiFile = (filename: string): boolean =>
  filename.replaceAll("\\", "/").includes("/apps/server/src/provider/pi/");

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow known broken provider imports (`MuseClient` from `@muse-code/sdk`, `node:readline` in Pi RPC).",
    },
  },
  createOnce(context) {
    let inPi = false;

    return {
      before() {
        inPi = isPiFile(context.filename);
      },
      ImportDeclaration(node) {
        const source = node.source.value;
        if (source === "@muse-code/sdk") {
          for (const specifier of node.specifiers) {
            if (
              specifier.type === "ImportSpecifier" &&
              specifier.imported.type === "Identifier" &&
              specifier.imported.name === "MuseClient"
            ) {
              context.report({
                node: specifier,
                message:
                  "Do not import `MuseClient` from `@muse-code/sdk`: it drops sessionless notifications (`usage/changed`) and cannot attach session MCP servers. Use the low-level transport/Connection API.",
              });
            }
          }
        }
        if (inPi && (source === "node:readline" || source === "readline")) {
          context.report({
            node: node.source,
            message:
              "Do not import `node:readline` in `provider/pi`: readline splits on U+2028, U+2029, and bare `\\r` inside JSON strings. Split JSONL frames on `\\n` bytes directly.",
          });
        }
      },
    };
  },
});

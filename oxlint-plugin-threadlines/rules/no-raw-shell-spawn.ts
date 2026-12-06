import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

// Provider spawns must not pass `shell: true` directly: untrusted arguments or
// paths become shell injection. Validated Windows `.cmd` launch helpers are the
// only allowlisted sites.
const ALLOWLISTED_SUFFIXES = [
  "/apps/server/src/provider/acp/AcpSessionRuntime.ts",
  "/apps/server/src/provider/acpRegistry/AcpRegistryLaunch.ts",
];

const isCheckedProviderFile = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  if (!normalized.includes("/apps/server/src/provider/")) return false;
  if (/\.(?:test|integration\.test)\.tsx?$/.test(normalized)) return false;
  return !ALLOWLISTED_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
};

const message =
  "Do not pass `shell: true` when spawning provider processes. Pass argv directly, or route Windows `.cmd` launches through the validated shell-safe helpers.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `{ shell: true }` in provider runtime code outside validated Windows `.cmd` launch helpers.",
    },
  },
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = isCheckedProviderFile(context.filename);
      },
      Property(node) {
        if (!active || node.computed) return;
        const key = getPropertyName(node.key);
        if (!Option.exists(key, (name) => name === "shell")) return;
        const value = unwrapExpression(node.value);
        if (Option.isSome(value) && value.value.type === "Literal" && value.value.value === true) {
          context.report({ node, message });
        }
      },
    };
  },
});

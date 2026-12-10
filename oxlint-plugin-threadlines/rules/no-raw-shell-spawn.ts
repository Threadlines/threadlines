import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

// Server and desktop spawns must not pass `shell: true` directly: untrusted
// arguments or paths become shell injection, and on Windows every `shell: true`
// spawns `cmd.exe` with quoting hazards and extra latency. Validated Windows
// `.cmd` launch helpers are the only allowlisted sites.
const ALLOWLISTED_SUFFIXES = [
  "/apps/server/src/cliSpawn.ts",
  "/apps/server/src/processRunner.ts",
  "/apps/server/src/provider/acp/AcpSessionRuntime.ts",
  "/apps/server/src/provider/acpRegistry/AcpRegistryLaunch.ts",
];

const isCheckedSpawnFile = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  if (!normalized.includes("/apps/server/src/") && !normalized.includes("/apps/desktop/src/")) {
    return false;
  }
  if (/\.(?:test|integration\.test)\.tsx?$/.test(normalized)) return false;
  return !ALLOWLISTED_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
};

const message =
  "Do not pass `shell: true` when spawning processes. Pass argv directly, or route Windows `.cmd` launches through the validated shell-safe helpers.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `{ shell: true }` in server and desktop runtime code outside validated Windows `.cmd` launch helpers.",
    },
  },
  createOnce(context) {
    let active = false;

    return {
      before() {
        active = isCheckedSpawnFile(context.filename);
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

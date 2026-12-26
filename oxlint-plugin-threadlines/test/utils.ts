import { it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";
import plugin from "../index.ts";

// The suites supply their own describe blocks. Register each fixture as one Vitest test.
RuleTester.describe = (_name, define) => define();
RuleTester.it = it;
const tester = new RuleTester();

export function createOxlintRuleHarness(
  ruleName: string,
  options?: { readonly extension?: "ts" | "tsx"; readonly filename?: string },
) {
  const [pluginName, key] = ruleName.split("/");
  const rule = key && plugin.rules[key];
  if (pluginName !== plugin.meta?.name || !rule) {
    throw new Error(`Unknown lint rule ${ruleName}`);
  }
  const filename = options?.filename ?? `fixture.${options?.extension ?? "ts"}`;

  return {
    valid(name: string, code: string) {
      tester.run(key, rule, { valid: [{ name, code, filename }], invalid: [] });
    },
    invalid(name: string, code: string, errors: RuleTester.InvalidTestCase["errors"] = 1) {
      tester.run(key, rule, {
        valid: [],
        invalid: [{ name, code, filename, errors }],
      });
    },
  };
}

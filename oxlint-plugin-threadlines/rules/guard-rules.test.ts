import { describe } from "vite-plus/test";

import { createOxlintRuleHarness } from "../test/utils.ts";

describe("threadlines/no-repos-import", () => {
  const rule = createOxlintRuleHarness("threadlines/no-repos-import");
  rule.valid(
    "allows package imports",
    `import * as Effect from "effect/Effect"; export { Effect };`,
  );
  rule.invalid(
    "forbids static import from .repos",
    `import * as Effect from "../../.repos/effect/packages/effect/src/Effect.ts"; export { Effect };`,
  );
  rule.invalid(
    "forbids dynamic import from .repos",
    `export const load = () => import("../.repos/effect/index.ts");`,
  );
});

describe("threadlines/no-unstepped-infinite-animation", () => {
  const rule = createOxlintRuleHarness("threadlines/no-unstepped-infinite-animation", {
    filename: "apps/web/src/components/Sample.tsx",
  });
  rule.valid(
    "allows stepped status pulse",
    `export const a = <span className="animate-status-pulse" />;`,
  );
  rule.invalid("forbids animate-pulse", `export const bad = <span className="animate-pulse" />;`);
  rule.invalid(
    "forbids variant-prefixed animate-ping",
    `export const bad = <span className="hover:animate-ping" />;`,
  );
});

describe("threadlines/no-sticky-bg-background", () => {
  const rule = createOxlintRuleHarness("threadlines/no-sticky-bg-background", {
    filename: "apps/web/src/components/Header.tsx",
  });
  rule.valid(
    "allows sticky with --surface-solid",
    `export const ok = <div className="sticky top-0 bg-[var(--surface-solid)]" />;`,
  );
  rule.invalid(
    "forbids sticky paired with bg-background",
    `export const bad = <div className="sticky top-0 bg-background" />;`,
  );
});

describe("threadlines/no-translucent-primary-solid", () => {
  const rule = createOxlintRuleHarness("threadlines/no-translucent-primary-solid", {
    filename: "apps/web/src/components/Btn.tsx",
  });
  rule.valid(
    "allows bg-primary-hover and low-alpha tints",
    `export const ok = <div className="bg-primary/10 hover:bg-primary-hover" />;`,
  );
  rule.invalid(
    "forbids hover:bg-primary/90",
    `export const bad = <div className="bg-primary hover:bg-primary/90" />;`,
  );
});

describe("threadlines/no-faded-muted-foreground", () => {
  const rule = createOxlintRuleHarness("threadlines/no-faded-muted-foreground", {
    filename: "apps/web/src/components/Row.tsx",
  });
  rule.valid(
    "allows opaque text-muted-foreground",
    `export const ok = <p className="text-muted-foreground" />;`,
  );
  rule.invalid(
    "flags text-muted-foreground/70",
    `export const bad = <p className="text-muted-foreground/70" />;`,
  );
});

describe("threadlines/no-raw-shell-spawn", () => {
  const providerRule = createOxlintRuleHarness("threadlines/no-raw-shell-spawn", {
    filename: "apps/server/src/provider/codex/Example.ts",
  });
  const serverRule = createOxlintRuleHarness("threadlines/no-raw-shell-spawn", {
    filename: "apps/server/src/vcs/Example.ts",
  });
  const desktopRule = createOxlintRuleHarness("threadlines/no-raw-shell-spawn", {
    filename: "apps/desktop/src/backend/Example.ts",
  });
  const allowedRegistry = createOxlintRuleHarness("threadlines/no-raw-shell-spawn", {
    filename: "apps/server/src/provider/acpRegistry/AcpRegistryLaunch.ts",
  });
  const allowedCliSpawn = createOxlintRuleHarness("threadlines/no-raw-shell-spawn", {
    filename: "apps/server/src/cliSpawn.ts",
  });
  providerRule.valid("allows shell: false", `export const opts = { shell: false };`);
  providerRule.invalid("forbids shell: true in providers", `export const opts = { shell: true };`);
  serverRule.invalid(
    "forbids shell: true in server runtime",
    `export const opts = { shell: true };`,
  );
  desktopRule.invalid(
    "forbids shell: true in desktop runtime",
    `export const opts = { shell: true };`,
  );
  allowedRegistry.valid("allows AcpRegistryLaunch.ts", `export const opts = { shell: true };`);
  allowedCliSpawn.valid("allows cliSpawn.ts", `export const opts = { shell: true };`);
});

describe("threadlines/no-restricted-provider-imports", () => {
  const museRule = createOxlintRuleHarness("threadlines/no-restricted-provider-imports", {
    filename: "apps/server/src/provider/muse/Host.ts",
  });
  const piRule = createOxlintRuleHarness("threadlines/no-restricted-provider-imports", {
    filename: "apps/server/src/provider/pi/PiRpc.ts",
  });
  museRule.valid(
    "allows low-level sdk imports",
    `import type { Connection } from "@muse-code/sdk"; export type C = Connection;`,
  );
  museRule.invalid(
    "forbids MuseClient facade",
    `import { MuseClient } from "@muse-code/sdk"; export { MuseClient };`,
  );
  piRule.valid("allows node:stream", `import * as Stream from "node:stream"; export { Stream };`);
  piRule.invalid(
    "forbids node:readline in pi",
    `import * as readline from "node:readline"; export { readline };`,
  );
});

describe("threadlines/no-transition-all-marketing", () => {
  const rule = createOxlintRuleHarness("threadlines/no-transition-all-marketing", {
    filename: "apps/marketing/src/components/Hero.tsx",
  });
  rule.valid("allows named transition", `export const ok = <div className="transition-colors" />;`);
  rule.invalid(
    "forbids transition-all",
    `export const bad = <div className="transition-all duration-200" />;`,
  );
});

describe("threadlines/no-raw-tailwind-palette", () => {
  const rule = createOxlintRuleHarness("threadlines/no-raw-tailwind-palette", {
    filename: "apps/web/src/components/Audit.tsx",
  });
  rule.valid(
    "allows semantic tokens",
    `export const ok = <div className="bg-warning/10 text-warning-foreground border-border text-success-foreground text-chart-1" />;`,
  );
  rule.invalid(
    "flags raw amber palette fill",
    `export const bad = <div className="bg-amber-500/10 text-amber-400" />;`,
  );
  rule.invalid(
    "flags dark-prefixed raw emerald text",
    `export const bad = <span className="dark:text-emerald-400" />;`,
  );
});

describe("threadlines/no-large-sans-tabular-nums", () => {
  const rule = createOxlintRuleHarness("threadlines/no-large-sans-tabular-nums", {
    filename: "apps/web/src/components/Audit.tsx",
  });
  rule.valid(
    "allows proportional large sans headline",
    `export const ok = <dd className="text-2xl font-semibold">$2.72</dd>;`,
  );
  rule.valid(
    "allows large tabular figures paired with font-mono",
    `export const ok = <dd className="text-2xl font-mono tabular-nums">$2.72</dd>;`,
  );
  rule.valid(
    "allows body-sized tabular-nums",
    `export const ok = <span className="text-sm tabular-nums">482,100</span>;`,
  );
  rule.valid(
    "allows proportional-nums opt-out inside a tabular-nums parent",
    `export const ok = <dl className="tabular-nums"><dd className="text-2xl proportional-nums">$2.72</dd></dl>;`,
  );
  rule.invalid(
    "flags direct text-2xl tabular-nums without font-mono",
    `export const bad = <dd className="text-2xl font-semibold tabular-nums">$2.72</dd>;`,
    // The JSX attribute and its string literal both report the violation.
    2,
  );
  rule.invalid(
    "flags text-2xl inheriting tabular-nums from a parent JSX element",
    `export const bad = <dl className="flex tabular-nums"><dd className="text-2xl font-semibold">$2.72</dd></dl>;`,
  );
});

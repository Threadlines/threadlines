import { RuntimeMode } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type OpenCodeRule,
  openCodeBrowserServerName,
  openCodeDeviceServerName,
  openCodePagesServerName,
  openCodeRulesWithGrant,
  openCodeSessionRules,
  openCodeThreadToolKey,
} from "./OpenCodeRules.ts";

/** OpenCode's evaluation: agent rules then session rules, last match wins, default ask. */
function effect(rules: ReadonlyArray<OpenCodeRule>, action: string, resource: string) {
  const match = (input: string, pattern: string) =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")}$`,
      "s",
    ).test(input);
  return (
    rules.findLast((rule) => match(action, rule.action) && match(resource, rule.resource))
      ?.effect ?? "ask"
  );
}

const BUILD_AGENT: ReadonlyArray<OpenCodeRule> = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "shell", resource: "rm *", effect: "deny" },
];
const PLAN_AGENT: ReadonlyArray<OpenCodeRule> = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: ".opencode/plans/*", effect: "allow" },
];

describe("openCodeSessionRules", () => {
  const ownKey = openCodeThreadToolKey("thread-a");
  const otherKey = openCodeThreadToolKey("thread-b");

  it("asks in Supervised mode without softening the user's own denies", () => {
    const rules = [
      ...BUILD_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "approval-required",
        agentRules: BUILD_AGENT,
        toolKey: ownKey,
        roomTools: false,
      }),
    ];
    expect(effect(rules, "shell", "ls")).toBe("ask");
    expect(effect(rules, "edit", "src/a.ts")).toBe("ask");
    expect(effect(rules, "shell", "rm -rf build")).toBe("deny");
    expect(effect(rules, "read", "src/a.ts")).toBe("allow");
  });

  it("keeps a deny's exceptions, never looser than the mode", () => {
    const supervised = [
      ...PLAN_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "approval-required",
        agentRules: PLAN_AGENT,
        toolKey: ownKey,
        roomTools: false,
      }),
    ];
    expect(effect(supervised, "edit", "src/a.ts")).toBe("deny");
    expect(effect(supervised, "edit", ".opencode/plans/plan.md")).toBe("ask");

    const fullAccess = [
      ...PLAN_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "full-access",
        agentRules: PLAN_AGENT,
        toolKey: ownKey,
        roomTools: false,
      }),
    ];
    expect(effect(fullAccess, "edit", ".opencode/plans/plan.md")).toBe("allow");
    expect(effect(fullAccess, "edit", "src/a.ts")).toBe("deny");
  });

  it("lets a session reach only its own thread's tools", () => {
    const rules = [
      ...BUILD_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "full-access",
        agentRules: BUILD_AGENT,
        toolKey: ownKey,
        roomTools: false,
      }),
    ];
    const own = `${openCodeBrowserServerName(ownKey)}_browser_snapshot`;
    const other = `${openCodeBrowserServerName(otherKey)}_browser_snapshot`;
    expect(effect(rules, own, "*")).toBe("allow");
    // A last-matching deny on resource `*` is also what hides the tool.
    expect(effect(rules, other, "*")).toBe("deny");
    expect(effect(rules, `threadlines_r_${ownKey}_room_agents`, "*")).toBe("deny");
  });

  it("lets a session with pages show them without asking, on its own thread only", () => {
    const rules = [
      ...BUILD_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "approval-required",
        agentRules: BUILD_AGENT,
        toolKey: ownKey,
        roomTools: false,
        agentPages: true,
      }),
    ];
    expect(effect(rules, `${openCodePagesServerName(ownKey)}_show_page`, "*")).toBe("allow");
    expect(effect(rules, `${openCodePagesServerName(otherKey)}_show_page`, "*")).toBe("deny");
  });

  it("lets only a session with devices reach its own thread's device tools", () => {
    const rulesWith = (deviceTools: boolean) => [
      ...BUILD_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "approval-required",
        agentRules: BUILD_AGENT,
        toolKey: ownKey,
        roomTools: false,
        deviceTools,
      }),
    ];
    const own = `${openCodeDeviceServerName(ownKey)}_device_open`;
    const other = `${openCodeDeviceServerName(otherKey)}_device_open`;
    expect(effect(rulesWith(true), own, "*")).toBe("allow");
    expect(effect(rulesWith(true), other, "*")).toBe("deny");
    expect(effect(rulesWith(false), own, "*")).toBe("deny");
  });

  it("denies all Threadlines browser tools when browserTools is false", () => {
    const rules = [
      ...BUILD_AGENT,
      ...openCodeSessionRules({
        runtimeMode: "full-access",
        agentRules: BUILD_AGENT,
        toolKey: ownKey,
        browserTools: false,
        roomTools: false,
      }),
    ];
    expect(effect(rules, `${openCodeBrowserServerName(ownKey)}_browser_snapshot`, "*")).toBe(
      "deny",
    );
  });

  it("honours a user's deny of Threadlines' own tools", () => {
    const agent: ReadonlyArray<OpenCodeRule> = [
      ...BUILD_AGENT,
      { action: "threadlines_b_*", resource: "*", effect: "deny" },
    ];
    const rules = [
      ...agent,
      ...openCodeSessionRules({
        runtimeMode: "full-access",
        agentRules: agent,
        toolKey: ownKey,
        roomTools: false,
      }),
    ];
    expect(effect(rules, `${openCodeBrowserServerName(ownKey)}_browser_snapshot`, "*")).toBe(
      "deny",
    );
  });

  it.each(RuntimeMode.literals)(
    "never lets a session start or change other sessions in %s mode",
    (runtimeMode) => {
      const agent: ReadonlyArray<OpenCodeRule> = [
        ...BUILD_AGENT,
        { action: "opencode_session_*", resource: "*", effect: "deny" },
        { action: "opencode_session_*", resource: "*", effect: "allow" },
        { action: "opencode_session_create", resource: "*", effect: "allow" },
      ];
      const rules = [
        ...agent,
        ...openCodeSessionRules({
          runtimeMode,
          agentRules: agent,
          toolKey: ownKey,
          roomTools: true,
        }),
      ];
      for (const tool of ["create", "prompt", "interrupt", "move", "rename"]) {
        expect(effect(rules, `opencode_session_${tool}`, "*"), tool).toBe("deny");
      }
      expect(effect(rules, "subagent", "general")).toBe("allow");
    },
  );

  it("allows the request's save patterns for the session, but nothing the user denies", () => {
    const rule = (resource: string, effect: OpenCodeRule["effect"]) => ({
      action: "shell",
      resource,
      effect,
    });
    const first = openCodeRulesWithGrant(
      [rule("*", "ask"), rule("npm publish *", "deny"), rule("npm publish --dry-run *", "ask")],
      { action: "shell", resources: ["npm test"], save: ["npm *"] },
    );
    expect(effect(first, "shell", "npm run build")).toBe("allow");
    expect(effect(first, "shell", "yarn test")).toBe("ask");
    expect(effect(first, "shell", "npm publish --tag next")).toBe("deny");
    expect(effect(first, "shell", "npm publish --dry-run --json")).toBe("ask");

    // An exception the user approves is allowed; the deny around it stays.
    const second = openCodeRulesWithGrant(first, {
      action: "shell",
      resources: ["npm publish --dry-run --json"],
    });
    expect(effect(second, "shell", "npm publish --dry-run --json")).toBe("allow");
    expect(effect(second, "shell", "npm publish --tag next")).toBe("deny");
    expect(effect(second, "shell", "npm run build")).toBe("allow");

    // A glob in an approved command is no pattern for what the user denies.
    const glob = openCodeRulesWithGrant(
      [rule("*", "ask"), rule("cat secret.env", "deny"), rule("cat ?.env", "ask")],
      { action: "shell", resources: ["cat *.env"] },
    );
    expect(effect(glob, "shell", "cat prod.env")).toBe("allow");
    expect(effect(glob, "shell", "cat secret.env")).toBe("deny");
  });

  it("changes nothing for other actions when one is allowed for the session", () => {
    const current: ReadonlyArray<OpenCodeRule> = [
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "rm *", effect: "deny" },
      { action: "*", resource: "src/*", effect: "ask" },
      { action: "edit", resource: "src/private", effect: "deny" },
      { action: "edit", resource: "src/generated", effect: "allow" },
    ];
    const granted = openCodeRulesWithGrant(current, {
      action: "shell",
      resources: ["npm test"],
      save: ["npm *"],
    });
    expect(effect(granted, "shell", "npm run build")).toBe("allow");
    for (const file of ["src/private", "src/generated", "src/a.ts"]) {
      expect(effect(granted, "edit", file)).toBe(effect(current, "edit", file));
    }
  });
});

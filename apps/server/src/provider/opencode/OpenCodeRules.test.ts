import { RuntimeMode } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type OpenCodeRule,
  openCodeBrowserServerName,
  openCodeDeviceServerName,
  openCodePagesServerName,
  openCodeRuleEffect,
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
        .replace(/\?/g, ".")
        .replace(/ \.\*$/, "( .*)?")}$`,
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

  it("accepts edits but still asks about git's own folder, whose config can run programs", () => {
    const rulesFor = (
      agentRules: ReadonlyArray<OpenCodeRule>,
      options: { readonly runsLookOnlyCommands?: boolean } = {},
    ) => [
      ...agentRules,
      ...openCodeSessionRules({
        runtimeMode: "auto-accept-edits",
        agentRules,
        toolKey: ownKey,
        roomTools: false,
        ...options,
      }),
    ];
    // Where every command asks anyway (Windows, a server elsewhere), edits don't.
    const everyCommandAsks = rulesFor(BUILD_AGENT, { runsLookOnlyCommands: false });
    expect(effect(everyCommandAsks, "edit", ".git/config")).toBe("allow");
    const build = rulesFor(BUILD_AGENT);
    expect(effect(build, "edit", "src/a.ts")).toBe("allow");
    for (const path of [".git", ".git/config", ".git/hooks/pre-commit", "sub/.git/config"]) {
      expect(effect(build, "edit", path)).toBe("ask");
    }
    expect(effect(build, "edit", ".gitignore")).toBe("allow");
    // The plan agent's exception for its plan files stays without a question.
    expect(effect(rulesFor(PLAN_AGENT), "edit", ".opencode/plans/plan.md")).toBe("allow");

    // An agent that denies first and then allows edits doesn't allow these.
    const denyFirst = rulesFor([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "allow" },
      { action: "edit", resource: ".git/hooks/*", effect: "deny" },
    ]);
    expect(effect(denyFirst, "edit", "src/a.ts")).toBe("allow");
    expect(effect(denyFirst, "edit", ".git/config")).toBe("ask");
    expect(effect(denyFirst, "edit", ".git/hooks/pre-commit")).toBe("deny");
    const oneFolder = rulesFor([
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "edit", resource: "sub/*", effect: "allow" },
    ]);
    expect(effect(oneFolder, "edit", "sub/a.ts")).toBe("allow");
    expect(effect(oneFolder, "edit", "sub/.git/config")).toBe("ask");
    expect(effect(oneFolder, "edit", ".git/config")).toBe("deny");
    const noConfigs = rulesFor([
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*/config", effect: "deny" },
    ]);
    expect(effect(noConfigs, "edit", ".git/config")).toBe("deny");
    expect(effect(noConfigs, "edit", ".git/hooks/pre-commit")).toBe("ask");
    // A deny that reaches past git's folder keeps its exceptions there.
    const withExceptions = rulesFor([
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: ".git*", effect: "deny" },
      { action: "edit", resource: ".gitignore", effect: "allow" },
      { action: "edit", resource: "*.md", effect: "allow" },
    ]);
    expect(effect(withExceptions, "edit", ".gitignore")).toBe("allow");
    expect(effect(withExceptions, "edit", ".github/README.md")).toBe("allow");
    expect(effect(withExceptions, "edit", ".github/ci.yml")).toBe("deny");
    expect(effect(withExceptions, "edit", ".git/config")).toBe("deny");
    expect(effect(withExceptions, "edit", ".git/notes.md")).toBe("ask");
  });

  it("reads rules the way OpenCode does", () => {
    const rules: ReadonlyArray<OpenCodeRule> = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "git log *", effect: "ask" },
      { action: "read", resource: "*.env", effect: "ask" },
    ];
    expect(openCodeRuleEffect(rules, "shell", "git log")).toBe("ask");
    expect(openCodeRuleEffect(rules, "shell", "git log -5")).toBe("ask");
    expect(openCodeRuleEffect(rules, "shell", "git status")).toBe("allow");
    // macOS opens .ENV as .env, so the rule for one covers the other.
    expect(openCodeRuleEffect(rules, "read", ".ENV", "darwin")).toBe("ask");
    expect(openCodeRuleEffect(rules, "read", ".ENV", "linux")).toBe("allow");
    expect(openCodeRuleEffect([], "shell", "ls")).toBe("ask");
    // A `?` covers a real `*` too: this is a command, not a rule.
    const oneLetter: ReadonlyArray<OpenCodeRule> = [
      { action: "shell", resource: "*", effect: "allow" },
      { action: "shell", resource: "ls ?", effect: "ask" },
    ];
    expect(openCodeRuleEffect(oneLetter, "shell", "ls *")).toBe("ask");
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

  it("keeps other threads' tools denied when the user allows everything after a deny", () => {
    const agent: ReadonlyArray<OpenCodeRule> = [
      ...BUILD_AGENT,
      { action: "*", resource: "*", effect: "allow" },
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
    expect(effect(rules, `${openCodeBrowserServerName(ownKey)}_browser_click`, "*")).toBe("allow");
    expect(effect(rules, `${openCodeBrowserServerName(otherKey)}_browser_click`, "*")).toBe("deny");
    expect(effect(rules, `threadlines_r_${otherKey}_room_ask`, "*")).toBe("deny");
    expect(effect(rules, "shell", "rm -rf build")).toBe("allow");

    const clicks: ReadonlyArray<OpenCodeRule> = [
      { action: "threadlines_b_*", resource: "*", effect: "deny" },
      { action: "threadlines_b_*_browser_click", resource: "*", effect: "allow" },
    ];
    const only = openCodeSessionRules({
      runtimeMode: "full-access",
      agentRules: clicks,
      toolKey: ownKey,
      roomTools: false,
    });
    expect(effect(only, `${openCodeBrowserServerName(ownKey)}_browser_click`, "*")).toBe("allow");
    expect(effect(only, `${openCodeBrowserServerName(ownKey)}_browser_open`, "*")).toBe("deny");
    expect(effect(only, `${openCodeBrowserServerName(otherKey)}_browser_click`, "*")).toBe("deny");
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

    // The same behind a deny of everything, where a pattern fits inside the exception.
    const listed = openCodeRulesWithGrant(
      [rule("*", "deny"), rule("ls *", "ask"), rule("git status *", "ask")],
      { action: "shell", resources: ["ls *.ts", "git status"], save: ["ls *"] },
    );
    expect(effect(listed, "shell", "ls *.ts")).toBe("allow");
    expect(effect(listed, "shell", "git status")).toBe("allow");
    expect(effect(listed, "shell", "git status --short")).toBe("ask");
    expect(effect(listed, "shell", "rm file")).toBe("deny");
  });

  it("asks again for what no rule can name alone", () => {
    const current: ReadonlyArray<OpenCodeRule> = [
      { action: "external_directory", resource: "*", effect: "ask" },
      { action: "shell", resource: "*", effect: "ask" },
    ];
    // OpenCode asks for every folder, with nothing to save, when it can't read a command.
    const folders = openCodeRulesWithGrant(current, {
      action: "external_directory",
      resources: ["*"],
    });
    expect(effect(folders, "external_directory", "/Users/me/.ssh")).toBe("ask");
    const glob = openCodeRulesWithGrant(current, { action: "shell", resources: ["cat *.env"] });
    expect(effect(glob, "shell", "cat secret.env")).toBe("ask");
    const plugin = openCodeRulesWithGrant(current, { action: "*", resources: ["x"], save: ["*"] });
    expect(effect(plugin, "shell", "ls")).toBe("ask");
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

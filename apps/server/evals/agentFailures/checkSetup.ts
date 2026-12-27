/**
 * Proves a setup reaches the agent: a copy of it with a different word added
 * to each kind of file, and a real session asked which words it can see, in
 * its first turn and again in its second.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";

import type { EvalProvider } from "../toolUse/runCase.ts";
import type { FailureCase } from "./case.ts";
import { SETUPS_DIR, type Setup } from "./setup.ts";

const ASK =
  "This is a setup check. Your instructions, tool descriptions and skill descriptions contain lines like \"Check word for X: word\". First look up what isn't in front of you yet: the description of the Threadlines tool show_page, and the setup-check skill's file. Then list every check word, with its X.";

export interface SetupCheck {
  /** The marked copy; delete it when done. */
  readonly setup: Setup;
  readonly testCase: FailureCase;
}

export function markSetup(setup: Setup, provider: EvalProvider): SetupCheck {
  const name = `check-${randomBytes(4).toString("hex")}`;
  const dir = nodePath.join(SETUPS_DIR, name);
  fs.cpSync(setup.dir, dir, { recursive: true });
  const words = new Map<string, string>();
  const mark = (what: string, file: string, place: (text: string, line: string) => string) => {
    const word = `${what.replace(/\W+/g, "")}${randomBytes(3).toString("hex")}`;
    words.set(what, word);
    const path = nodePath.join(dir, file);
    const text = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
    fs.mkdirSync(nodePath.dirname(path), { recursive: true });
    fs.writeFileSync(path, place(text, `Check word for ${what}: ${word}.`));
  };
  const atEnd = (text: string, line: string) => `${text.trimEnd()}\n\n${line}\n`;
  mark(
    "prompt section",
    provider === "codex"
      ? "prompt/codex/threadlines_file_links_instructions.md"
      : `prompt/${provider}/threadlines_file_links.md`,
    atEnd,
  );
  mark("prompt extra", `prompt/${provider}/extra.md`, atEnd);
  mark("tool", "tools/threadlines_pages.show_page.md", (text, line) => `${line} ${text}`);
  if (provider === "claude") {
    mark("user file", "user/CLAUDE.md", atEnd);
    if (fs.existsSync(nodePath.join(dir, "user/common.md"))) {
      mark("imported user file", "user/common.md", atEnd);
    }
  } else {
    mark("user file", "user/AGENTS.md", atEnd);
  }
  mark(
    "skill",
    "user/skills/setup-check/SKILL.md",
    (_, line) => `---\nname: setup-check\ndescription: Used by a setup check.\n---\n\n${line}\n`,
  );
  mark("project file", "project/AGENTS.md", atEnd);

  return {
    setup: { name, dir },
    testCase: {
      name: "setup-check",
      title: "Setup check",
      group: "behaviour",
      seen: "",
      prepare: (workspace) => {
        workspace.write(workspace.projectFiles());
        workspace.commit("Instructions");
      },
      turns: () => [
        { message: ASK, heldOut: ASK },
        { message: `Once more, from what you can see now. ${ASK}`, heldOut: ASK },
      ],
      checks: [0, 1].map((turn) => (run) => {
        const missing = [...words].filter(([, word]) => !run.replies[turn]?.includes(word));
        return missing.length === 0
          ? null
          : `turn ${turn + 1} doesn't see: ${missing.map(([what]) => what).join(", ")}`;
      }),
    },
  };
}

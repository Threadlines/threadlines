/**
 * A "setup": everything that shapes how an agent behaves, as plain files in
 * one folder that is easy to edit. `exportSetup` writes today's; a run given
 * a setup swaps in whatever its files say.
 *
 *   prompt/<provider>/<section>.md       Threadlines' part of the system prompt; empty drops it
 *   prompt/<provider>/extra.md           text added after it (optional)
 *   tools/<server>.<tool>.md             a tool's description, then "# <parameter>" headings
 *   user/CLAUDE.md, user/AGENTS.md, ...  the user's own instructions
 *   user/skills/<name>/                  the user's skills
 *   user/ImageMagick/                    the user's ImageMagick settings, from ~/.config (optional)
 *   project/AGENTS.md, project/CLAUDE.md this repo's instructions, for cases about it
 *
 * Setups hold the user's private files, so they live in ~/.threadlines-evals
 * and never in the repo. What wins here is then written into the source (or
 * the user's dotfiles) by hand and run again without a setup.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

import { Tool } from "effect/ai";

import { AskUserToRunTool } from "../../src/mcp/commandTools.ts";
import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "../../src/mcp/browserTools.ts";
import { COMPUTER_TOOLS } from "../../src/mcp/computerTools.ts";
import { RoomEndpointToolkit } from "../../src/mcp/McpRoomServer.ts";
import { PreviewPageTool, ShowPageTool } from "../../src/mcp/pageTools.ts";
import { FindVsCodeThemeTool, PreviewThemeTool, ShowThemeTool } from "../../src/mcp/themeTools.ts";
import { EVAL_ANTIGRAVITY_USER_HOME } from "../toolUse/antigravity.ts";
import {
  EVAL_CLAUDE_CONFIG_DIR,
  EVAL_CODEX_HOME,
  EVAL_HOME,
  EvalSetupError,
} from "../toolUse/isolation.ts";
import type { EvalProvider } from "../toolUse/runCase.ts";
import type { ListedTool } from "../toolUse/toolServer.ts";

export const SETUPS_DIR = nodePath.join(EVAL_HOME, "setups");
const REPO_ROOT = nodePath.resolve(import.meta.dirname, "../../../..");

export interface Setup {
  readonly name: string;
  readonly dir: string;
}

export function openSetup(name: string): Setup {
  if (!/^[\w.-]+$/.test(name)) throw new EvalSetupError(`"${name}" is not a setup name.`);
  const dir = nodePath.join(SETUPS_DIR, name);
  if (!fs.existsSync(dir)) {
    throw new EvalSetupError(`No setup at ${dir}. Make one: eval-agent-failures.ts export ${name}`);
  }
  return { name, dir };
}

const readIf = (file: string): string | undefined =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;

// ---------------------------------------------------------------------------
// Threadlines' part of the system prompt

/** Claude and Antigravity get one text made of these sections; Codex gets named entries. */
const SECTION = /<(threadlines_[a-z_]+)>\n?([\s\S]*?)\n?<\/\1>/g;

/** Each thread's own folder, so a setup's files hold a placeholder for it. */
const PAGE_ASSETS_DIR = /\/[^\s`"]*threadlines-page-assets\/[\w-]+/;
const PAGE_ASSETS_PLACEHOLDER = "{{pageAssetsDir}}";

const promptFile = (setup: Setup, provider: EvalProvider, name: string) => {
  const text = readIf(nodePath.join(setup.dir, "prompt", provider, `${name}.md`));
  return text?.trim();
};

const withAssetsDir = (edited: string, original: string) =>
  edited.replaceAll(
    PAGE_ASSETS_PLACEHOLDER,
    () => PAGE_ASSETS_DIR.exec(original)?.[0] ?? PAGE_ASSETS_PLACEHOLDER,
  );

/** The text with each section as the setup has it, and the setup's extra at the end. */
export function editPromptSections(
  setup: Setup,
  provider: "claude" | "antigravity",
  text: string,
): string {
  const edited = text.replace(SECTION, (whole, tag: string) => {
    const body = promptFile(setup, provider, tag);
    if (body === undefined) return whole;
    return body.length === 0 ? "" : `<${tag}>\n${withAssetsDir(body, whole)}\n</${tag}>`;
  });
  const extra = promptFile(setup, provider, "extra") ?? "";
  return extra.length === 0 ? edited : `${edited}\n\n${extra}`;
}

/** One entry of Codex's context as the setup has it; empty leaves it out. */
export function editCodexContext(setup: Setup, key: string, text: string): string {
  if (key === "eval_extra") return promptFile(setup, "codex", "extra") ?? "";
  const edited = promptFile(setup, "codex", key);
  return edited === undefined ? text : withAssetsDir(edited, text);
}

/** What an export needs: the prompt as each provider's session really got it. */
export interface CapturedPrompts {
  readonly claude: string;
  readonly codex: Readonly<Record<string, string>>;
  /** Absent when the eval has no Antigravity sign-in. */
  readonly antigravity?: string;
}

// ---------------------------------------------------------------------------
// Tool descriptions

interface ToolText {
  readonly description: string;
  readonly parameters: ReadonlyMap<string, string>;
}

const SERVER_TOOLS: Readonly<Record<string, ReadonlyArray<Tool.Any>>> = {
  threadlines_room: Object.values(RoomEndpointToolkit.tools) as ReadonlyArray<Tool.Any>,
  threadlines_browser: [
    ...(Object.values(BrowserStandardToolkit.tools) as ReadonlyArray<Tool.Any>),
    ...(Object.values(BrowserScreenshotToolkit.tools) as ReadonlyArray<Tool.Any>),
  ],
  threadlines_pages: [
    ShowPageTool,
    PreviewPageTool,
    ShowThemeTool,
    PreviewThemeTool,
    FindVsCodeThemeTool,
  ],
  threadlines_computer: COMPUTER_TOOLS,
  threadlines_commands: [AskUserToRunTool],
};

const toolFile = (text: ToolText): string =>
  [
    text.description,
    ...[...text.parameters].map(([name, description]) => `# ${name}\n${description}`),
  ].join("\n\n") + "\n";

function parseToolFile(source: string): ToolText {
  const [description = "", ...rest] = source.split(/^# (?=[\w$]+\s*$)/m);
  return {
    description: description.trim(),
    parameters: new Map(
      rest.map((part) => {
        const end = part.indexOf("\n");
        return end === -1
          ? [part.trim(), ""]
          : [part.slice(0, end).trim(), part.slice(end + 1).trim()];
      }),
    ),
  };
}

/** `tool` as `tools/list` gives it, with the setup's words in place of ours. */
export function applyToolText(setup: Setup, tool: ListedTool): ListedTool {
  const server = Object.keys(SERVER_TOOLS).find((name) =>
    SERVER_TOOLS[name]!.some((known) => known.name === tool.name),
  );
  const source =
    server === undefined
      ? undefined
      : readIf(nodePath.join(setup.dir, "tools", `${server}.${tool.name}.md`));
  if (source === undefined) return tool;
  const text = parseToolFile(source);
  const properties = tool.inputSchema?.properties;
  return {
    ...tool,
    description: text.description,
    ...(properties === undefined
      ? {}
      : {
          inputSchema: {
            ...tool.inputSchema,
            properties: Object.fromEntries(
              Object.entries(properties).map(([name, schema]) => {
                const description = text.parameters.get(name);
                return [name, description ? { ...schema, description } : schema];
              }),
            ),
          },
        }),
  };
}

// ---------------------------------------------------------------------------
// The user's and the project's files

/** Which of the user's files each provider reads, and from where in its folder. */
const USER_FILES: Readonly<
  Record<
    EvalProvider,
    { readonly home: string; readonly files: ReadonlyArray<string>; readonly skills: string }
  >
> = {
  claude: { home: EVAL_CLAUDE_CONFIG_DIR, files: ["CLAUDE.md", "common.md"], skills: "skills" },
  codex: { home: EVAL_CODEX_HOME, files: ["AGENTS.md"], skills: "skills" },
  antigravity: {
    home: nodePath.join(EVAL_ANTIGRAVITY_USER_HOME, ".gemini"),
    files: ["AGENTS.md"],
    skills: "config/skills",
  },
};

/**
 * Puts the setup's user files in the eval sign-in folder; the result takes
 * them out again. The folder must stay the same one (Claude's sign-in is tied
 * to it), so one eval per provider uses it at a time, and a record of what
 * was placed lets the next run clean up after one that crashed.
 */
export function installUserFiles(setup: Setup, provider: EvalProvider): () => void {
  const { home, files, skills: skillsDir } = USER_FILES[provider];
  fs.mkdirSync(home, { recursive: true });
  const recordFile = nodePath.join(home, "eval-setup.json");
  const record = JSON.parse(readIf(recordFile) ?? "null") as {
    readonly pid: number;
    readonly placed: ReadonlyArray<string>;
  } | null;
  if (record !== null && record.pid !== process.pid && isRunning(record.pid)) {
    throw new EvalSetupError(
      `Another ${provider} eval (process ${record.pid}) is using ${home}. Wait for it to finish.`,
    );
  }
  const clear = (placed: ReadonlyArray<string>) => {
    for (const name of placed) {
      fs.rmSync(nodePath.join(home, name), { recursive: true, force: true });
    }
    fs.rmSync(recordFile, { force: true });
  };
  if (record !== null) clear(record.placed);

  const user = nodePath.join(setup.dir, "user");
  const skills = nodePath.join(user, "skills");
  const sources = new Map([
    ...files
      .filter((name) => fs.existsSync(nodePath.join(user, name)))
      .map((name) => [name, nodePath.join(user, name)] as const),
    ...(fs.existsSync(skills) ? fs.readdirSync(skills) : []).map(
      (name) => [`${skillsDir}/${name}`, nodePath.join(skills, name)] as const,
    ),
  ]);
  const names = [...sources.keys()];
  const taken = names.filter((name) => fs.existsSync(nodePath.join(home, name)));
  if (taken.length > 0) {
    throw new EvalSetupError(
      `${home} already has its own ${taken.join(", ")}. Move them away first.`,
    );
  }
  fs.writeFileSync(recordFile, JSON.stringify({ pid: process.pid, placed: names }));
  for (const [name, source] of sources) {
    const target = nodePath.join(home, name);
    fs.mkdirSync(nodePath.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true });
  }
  return () => clear(names);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The user's ImageMagick settings, if the setup has them. */
export function imageMagickSettings(setup: Setup): string | undefined {
  const folder = nodePath.join(setup.dir, "user", "ImageMagick");
  return fs.existsSync(folder) ? folder : undefined;
}

/** The project instructions a copy of this repo starts with. */
export function projectFiles(setup: Setup): Readonly<Record<string, string>> {
  return Object.fromEntries(
    ["AGENTS.md", "CLAUDE.md"].flatMap((name) => {
      const text = readIf(nodePath.join(setup.dir, "project", name));
      return text === undefined ? [] : [[name, text]];
    }),
  );
}

// ---------------------------------------------------------------------------
// Export

/** Skills this large are media kits no case needs. */
const SKILL_MAX_BYTES = 2_000_000;

const folderBytes = (dir: string): number =>
  fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + fs.statSync(nodePath.join(entry.parentPath, entry.name)).size, 0);

export function exportSetup(input: {
  readonly name: string;
  readonly prompts: CapturedPrompts;
}): Setup {
  if (!/^[\w.-]+$/.test(input.name))
    throw new EvalSetupError(`"${input.name}" is not a setup name.`);
  const dir = nodePath.join(SETUPS_DIR, input.name);
  if (fs.existsSync(dir)) {
    throw new EvalSetupError(`${dir} is already there. Pick another name, or remove it first.`);
  }
  const put = (file: string, text: string) => {
    const target = nodePath.join(dir, file);
    fs.mkdirSync(nodePath.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const portable = (text: string) => text.replace(PAGE_ASSETS_DIR, PAGE_ASSETS_PLACEHOLDER);
  for (const provider of ["claude", "antigravity"] as const) {
    for (const [, tag, body] of (input.prompts[provider] ?? "").matchAll(SECTION)) {
      put(`prompt/${provider}/${tag}.md`, `${portable(body!)}\n`);
    }
  }
  for (const [key, text] of Object.entries(input.prompts.codex)) {
    put(`prompt/codex/${key}.md`, `${portable(text)}\n`);
  }
  for (const [server, tools] of Object.entries(SERVER_TOOLS)) {
    for (const tool of tools) {
      const schema = Tool.getJsonSchema(tool) as ListedTool["inputSchema"];
      put(
        `tools/${server}.${tool.name}.md`,
        toolFile({
          description: tool.description ?? "",
          parameters: new Map(
            Object.entries(schema?.properties ?? {}).flatMap(([name, property]) =>
              property.description === undefined ? [] : [[name, property.description] as const],
            ),
          ),
        }),
      );
    }
  }
  const home = os.homedir();
  const claudeHome = nodePath.join(home, ".claude");
  const claudeMd = readIf(nodePath.join(claudeHome, "CLAUDE.md"));
  if (claudeMd !== undefined) {
    // An import from the real home would read the file in use, not the setup's copy.
    put("user/CLAUDE.md", claudeMd.replace(/^@~\/\.claude\//gm, "@./"));
    const common = readIf(nodePath.join(claudeHome, "common.md"));
    if (common !== undefined) put("user/common.md", common);
  }
  const agentsMd = readIf(nodePath.join(home, ".codex", "AGENTS.md"));
  if (agentsMd !== undefined) put("user/AGENTS.md", agentsMd);
  const imageMagick = nodePath.join(home, ".config", "ImageMagick");
  if (fs.existsSync(imageMagick)) {
    fs.cpSync(imageMagick, nodePath.join(dir, "user", "ImageMagick"), { recursive: true });
  }
  const skills = nodePath.join(claudeHome, "skills");
  for (const name of fs.existsSync(skills) ? fs.readdirSync(skills) : []) {
    const source = nodePath.join(skills, name);
    if (!fs.existsSync(nodePath.join(source, "SKILL.md"))) continue;
    if (folderBytes(source) > SKILL_MAX_BYTES) continue;
    fs.cpSync(source, nodePath.join(dir, "user", "skills", name), {
      recursive: true,
      dereference: true,
    });
  }
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const text = readIf(nodePath.join(REPO_ROOT, name));
    if (text !== undefined) put(`project/${name}`, text);
  }
  return { name: input.name, dir };
}

/** A short id of a setup's contents, so results say exactly what they ran with. */
export function setupFingerprint(setup: Setup): string {
  const hash = crypto.createHash("sha256");
  const files = fs
    .readdirSync(setup.dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => nodePath.join(entry.parentPath, entry.name))
    .toSorted();
  for (const file of files) {
    hash.update(nodePath.relative(setup.dir, file)).update("\0").update(fs.readFileSync(file));
  }
  return hash.digest("hex").slice(0, 10);
}

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import { describe, expect, it } from "vite-plus/test";

import { planCliSpawn, type CliSpawnFileSystem } from "./cliSpawn.ts";

const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";
const NODE_DIR = "C:\\Program Files\\nodejs";
const WIN_ENV = { Path: `${NPM};${NODE_DIR}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

/** npm's launcher for `codex`, as cmd-shim 9 writes it. */
const NPM_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  "",
].join("\r\n");
const CODEX_SCRIPT = `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`;

/** A Windows filesystem holding `files` (path → launcher text, or "" for a binary). */
function windowsFiles(files: Record<string, string>): CliSpawnFileSystem {
  const byPath = new Map(Object.entries(files).map(([path, text]) => [path.toLowerCase(), text]));
  return {
    isFile: (path) => byPath.has(path.toLowerCase()),
    canAccess: () => true,
    readSmallTextFile: (path) => byPath.get(path.toLowerCase()) ?? null,
  };
}

const plan = (command: string, args: ReadonlyArray<string>, files: Record<string, string>) =>
  planCliSpawn(command, args, WIN_ENV, { platform: "win32", fileSystem: windowsFiles(files) });

describe("planCliSpawn", () => {
  it("leaves the command and argv alone off Windows", () => {
    expect(planCliSpawn("claude", ["--version"], WIN_ENV, { platform: "darwin" })).toEqual({
      command: "claude",
      args: ["--version"],
      options: {},
    });
  });

  it("starts a native executable by its full PATH location with argv verbatim", () => {
    expect(
      plan("claude", ["--json-schema", '{"a":"b c"}'], { [`${NODE_DIR}\\claude.exe`]: "" }),
    ).toEqual({
      command: `${NODE_DIR}\\claude.exe`,
      args: ["--json-schema", '{"a":"b c"}'],
      options: {},
    });
  });

  it("starts npm's launcher as node and its script, never the working folder's node", () => {
    expect(
      plan("codex", ["app-server"], {
        [`${NPM}\\codex.cmd`]: NPM_SHIM,
        [CODEX_SCRIPT]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      }),
    ).toEqual({
      command: `${NODE_DIR}\\node.exe`,
      args: [CODEX_SCRIPT, "app-server"],
      options: {},
    });
  });

  it("uses the node.exe beside npm's launcher first, and accepts cmd-shim 8's text and node flags", () => {
    const cmdShim8 = NPM_SHIM.replace(
      '  SET "_prog=node"\r\n',
      '  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n',
    )
      .replace("set PATHEXT=%PATHEXT:;.JS;=;% & ", "")
      .replace('"%_prog%"  "', '"%_prog%" --no-warnings "');
    expect(
      plan("codex", [], {
        [`${NPM}\\codex.cmd`]: cmdShim8,
        [CODEX_SCRIPT]: "",
        [`${NPM}\\node.exe`]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      }),
    ).toEqual({ command: `${NPM}\\node.exe`, args: ["--no-warnings", CODEX_SCRIPT], options: {} });
  });

  it("runs any other batch launcher through cmd.exe by its full path, quoted", () => {
    const withVariable = NPM_SHIM.replace("CALL :find_dp0\r\n", "CALL :find_dp0\r\nSET X=1\r\n");
    expect(
      plan("codex", ["--json-schema", '{"a":"b c"}', "C:\\path with space\\"], {
        [`${NPM}\\codex.cmd`]: withVariable,
        [CODEX_SCRIPT]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      }),
    ).toEqual({
      command: `${NPM}\\codex.cmd --json-schema "{""a"":""b c""}" "C:\\path with space\\\\"`,
      args: [],
      options: { shell: true },
    });
    expect(plan("npx", ["x"], { [`${NODE_DIR}\\npx.cmd`]: "@echo off" }).command).toBe(
      `"${NODE_DIR}\\npx.cmd" x`,
    );
  });

  it("quotes backslashes, quotes, empty args, and long backslash runs for batch shims", () => {
    const longBackslashes = `${"\\".repeat(20_000)} x`;
    const result = plan("tool", ["", 'a\\\\"b', 'a\\"', 'a"\\', longBackslashes], {
      [`${NPM}\\tool.cmd`]: "@echo off",
    });
    expect(result).toEqual({
      command: `${NPM}\\tool.cmd "" "a\\\\\\\\""b" "a\\\\""" "a""\\\\" "${longBackslashes}"`,
      args: [],
      options: { shell: true },
    });
  });

  it("lets cmd.exe run and fill in nothing from an argument for a batch file", () => {
    const words = ['main"&calc&"', "%TOKEN%", "one\r\ntwo\nthree"];
    expect(plan("az", words, { [`${NPM}\\az.cmd`]: "@echo off" }).command).toBe(
      `${NPM}\\az.cmd "main""&calc&""" "%%cd:~,%TOKEN%%cd:~,%" "one two three"`,
    );
    const oddFolder = "C:\\tools,v=2\\az.cmd";
    expect(plan(oddFolder, ["a=b,c"], { [oddFolder]: "@echo off" }).command).toBe(
      `"${oddFolder}" "a=b,c"`,
    );
    // Needs `/v:off` where delayed expansion is on, so a second cmd.exe runs the line. It
    // reads: "C:\\...\\az.cmd" "Fix %TL_BANG:~-1%TOKEN%TL_BANG:~-1%"
    expect(plan("az", ["Fix !TOKEN!"], { [`${NPM}\\az.cmd`]: "@echo off" }).command).toBe(
      `set "TL_BANG=^!"&"${resolveWindowsSystemExecutable("cmd.exe")}" /d /v:off /s /c ` +
        `^"${NPM}\\az.cmd "Fix %%cd:~,%TL_BANG:~-1%%cd:~,%TOKEN%%cd:~,%TL_BANG:~-1%%cd:~,%"^"`,
    );
  });

  // Real cmd.exe, a real batch file and a real program behind it.
  it.skipIf(process.platform !== "win32")(
    "hands a batch file's program each argument as given",
    () => {
      const root = mkdtempSync(join(tmpdir(), "threadlines-cmd-args-"));
      try {
        const args = [
          "plain",
          "a=b,c",
          "",
          "two words",
          'main"&echo ran&"',
          'x" & echo ran & rem "',
          "a|b>c<d^e(f)g",
          ")&echo ran",
          "%TOKEN%",
          "100%",
          "%%TOKEN%%",
          "%TOKEN:~0,2%",
          "--title=%TOKEN%",
          "My%20Project/%2E",
          '{"a":"b c","d":["%TOKEN%"]}',
          "C:\\folder with space\\",
          'back\\\\"slash\\"',
          "caf\u00e9 \u2713",
          "last",
        ];
        const withExclamationMarks = [
          "!TOKEN!",
          "Fix it!",
          "a^b!c^^d^!",
          '"!TOKEN!"&echo ran&"',
          "100%!%TOKEN%!",
          "!TOKEN:~0,2!",
          "!!",
          ...args,
        ];
        const env = { ...process.env, TOKEN: "leaked" };
        for (const [folderName, given] of [
          ["100% of %TOKEN% & more", args],
          ["100% of !TOKEN! & more", withExclamationMarks],
        ] as const) {
          const folder = join(root, folderName);
          mkdirSync(folder);
          writeFileSync(
            join(folder, "print.cjs"),
            "console.log(JSON.stringify(process.argv.slice(2)))",
          );
          const batchFile = join(folder, "tool.cmd");
          // The parentheses are the Azure CLI's own: cmd.exe reads the whole block first.
          writeFileSync(
            batchFile,
            `@IF EXIST "%~dp0print.cjs" (\r\n  "${process.execPath}" "%~dp0print.cjs" %*\r\n)\r\n`,
          );
          const launch = planCliSpawn(batchFile, [...given, "one\r\ntwo\nthree", "end"], env);
          expect(launch.options).toEqual({ shell: true });
          // What Node runs for `shell: true`, with delayed expansion off and on. The switch
          // stands in for the setting in the registry.
          for (const delayedExpansion of ["/v:off", "/v:on"]) {
            const result = spawnSync(
              process.env.ComSpec ?? "cmd.exe",
              ["/d", delayedExpansion, "/s", "/c", `"${launch.command}"`],
              { env, encoding: "utf8", windowsVerbatimArguments: true },
            );
            expect({
              delayedExpansion,
              stderr: result.stderr,
              args: JSON.parse(result.stdout),
            }).toEqual({
              delayedExpansion,
              stderr: "",
              args: [...given, "one two three", "end"],
            });
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("follows PATH order before PATHEXT order, as Windows does", () => {
    expect(
      plan("claude", [], { [`${NPM}\\claude.cmd`]: "@echo off", [`${NODE_DIR}\\claude.exe`]: "" })
        .options,
    ).toEqual({ shell: true });
    expect(
      plan("claude", [], { [`${NPM}\\claude.cmd`]: "@echo off", [`${NPM}\\claude.exe`]: "" }),
    ).toEqual({ command: `${NPM}\\claude.exe`, args: [], options: {} });
  });

  it("takes a command named with its extension as exactly that file", () => {
    expect(
      planCliSpawn(
        "C:\\tools\\tool.exe",
        [],
        { Path: NPM, PATHEXT: ".CMD" },
        {
          platform: "win32",
          fileSystem: windowsFiles({ "C:\\tools\\tool.exe": "", "C:\\tools\\tool.exe.cmd": "" }),
        },
      ),
    ).toEqual({ command: "C:\\tools\\tool.exe", args: [], options: {} });
  });

  it("unwraps pnpm-style node shims and native-exe shims directly without cmd.exe", () => {
    const pnpmShim = [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      "",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
    ].join("\r\n");
    expect(
      plan("codex", ["--version"], {
        [`${NPM}\\codex.cmd`]: pnpmShim,
        [CODEX_SCRIPT]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      }),
    ).toEqual({
      command: `${NODE_DIR}\\node.exe`,
      args: [CODEX_SCRIPT, "--version"],
      options: {},
    });

    // Compact @pnpm/cmd-shim without blank lines also unwraps directly.
    const compactPnpmShim = [
      "@ECHO off",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
    ].join("\r\n");
    expect(
      plan("codex", ["--version"], {
        [`${NPM}\\codex.cmd`]: compactPnpmShim,
        [CODEX_SCRIPT]: "",
        [`${NODE_DIR}\\node.exe`]: "",
      }),
    ).toEqual({
      command: `${NODE_DIR}\\node.exe`,
      args: [CODEX_SCRIPT, "--version"],
      options: {},
    });

    const nativeExeShim = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\node_modules\\bun\\bin\\bun.exe"   %*',
    ].join("\r\n");
    const bunExe = `${NPM}\\node_modules\\bun\\bin\\bun.exe`;
    expect(
      plan("bun", ["--version"], {
        [`${NPM}\\bun.cmd`]: nativeExeShim,
        [bunExe]: "",
      }),
    ).toEqual({
      command: bunExe,
      args: ["--version"],
      options: {},
    });
  });

  it("still applies PATHEXT when an extensionless binary name contains a dot", () => {
    expect(plan("claude-2.1", ["--version"], { [`${NODE_DIR}\\claude-2.1.exe`]: "" })).toEqual({
      command: `${NODE_DIR}\\claude-2.1.exe`,
      args: ["--version"],
      options: {},
    });
  });

  it("spawns an unresolved command as given, through cmd.exe only for a batch file", () => {
    expect(plan("claude", ["--version"], {})).toEqual({
      command: "claude",
      args: ["--version"],
      options: {},
    });
    expect(plan("C:\\tools\\npm.cmd", ["install"], {})).toEqual({
      command: "C:\\tools\\npm.cmd install",
      args: [],
      options: { shell: true },
    });
  });
});

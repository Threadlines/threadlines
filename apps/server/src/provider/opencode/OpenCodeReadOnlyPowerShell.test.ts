// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";

import { parseReadOnlyPowerShellCommand } from "./OpenCodeReadOnlyPowerShell.ts";

const LOOKS_AROUND = [
  "Get-ChildItem -Force",
  "ls src",
  "dir -File -Filter *.ts src",
  "Get-ChildItem -Path . -Exclude node_modules,dist | Select-Object -ExpandProperty FullName -First 50",
  "Get-ChildItem -LiteralPath 'src/[id]' -Name",
  "Get-Content package.json",
  "cat README.md, package.json -TotalCount 40",
  'Get-Content -Raw "docs/my notes.md"',
  "gc src\\index.ts | Select-Object -Skip 10 -First 30",
  "Get-Content src/a.ts | Select-String 'foo\\(' -Context 2",
  'Select-String -Path src/a.ts -Pattern "todo|fixme" -CaseSensitive',
  // One list, spaces and all: `fixme` is not the file to search.
  "Select-String -Pattern todo , fixme -Path src/a.ts",
  "Select-String todo ,fixme src/a.ts",
  "Get-ChildItem | Sort-Object Length -Descending | Format-Table Name, Length -AutoSize",
  "Test-Path .git; Get-Location",
  "Get-ChildItem missing -ErrorAction SilentlyContinue 2>$null",
  "Get-Content a.log 2>&1 | Measure-Object -Line",
  "echo '---' done && ls || pwd\nResolve-Path src",
];

/** Written for other systems: PowerShell only prints an error. */
const RUNS_NOTHING = ["ls -la", "ls -al src", "dir -lah", "ls -lh; Get-Location"];

describe("parseReadOnlyPowerShellCommand", () => {
  it.each([...LOOKS_AROUND, ...RUNS_NOTHING])("lets %j through", (command) => {
    expect(parseReadOnlyPowerShellCommand(command)).not.toBeNull();
  });

  it.each([
    // Writes, deletes or runs something.
    "Remove-Item build -Recurse",
    "Set-Content a.txt x",
    "ls > files.txt",
    "ls >> files.txt",
    "ls 2>errors.txt",
    "echo a > $null/x",
    "ls | Out-File files.txt",
    "ls | Tee-Object files.txt",
    "ls | ForEach-Object Delete",
    "ls; rm x",
    "ls\nrm x",
    "ls & rm x",
    "& ls",
    ". ./run.ps1",
    "./ls",
    "'ls' src",
    // Programs get their arguments as one text, which each splits its own way.
    "git status",
    "rg todo",
    "npm test",
    // Not the words it looks like: PowerShell works these out first.
    "ls $HOME",
    'cat "$HOME/a.txt"',
    "cat (rm x)",
    'echo "$(rm x)"',
    "ls | Where-Object { rm x }",
    "ls | Select-Object @{n='a';e={rm x}}",
    "cat @args",
    "cat .en`v",
    "cat 'a'b",
    "echo \u2018a; rm x\u2019",
    'echo "a\u201d; rm x; "b"',
    "ls # rm x",
    "ls --% x",
    // Would print what is in files nobody named.
    "ls -Force | Get-Content",
    "ls -Force | Select-String KEY",
    "Get-Item .env | sort | Select-String KEY",
    "echo .env | Get-Content",
    "ls -Name | cat",
    // Another spelling of a file, or a place that isn't in a folder.
    "cat .env.",
    "cat '.env '",
    "cat ENV~1",
    "cat .en?",
    "cat .en[v]",
    "cat *",
    "cat .env::$DATA",
    "cat .env:hidden",
    "ls Env:",
    "ls HKLM:/Software",
    "ls ~",
    "ls ..",
    "cat ../x",
    "cat //server/share/x",
    "cat '\\\\server\\share\\x'",
    "ls -Filter ../*",
    // Goes through a link to a folder outside the project, or to the folder above.
    "ls -Recurse",
    "ls -Depth 2",
    "Get-Item . | Select-Object -ExpandProperty Parent",
    // Options that aren't on the list, are shortened, or are given in one word.
    "cat a.log -Wait",
    "cat a.txt -Stream hidden",
    "ls -Dir",
    "ls -l",
    "ls -ah",
    "ls -lR",
    "ls -la ..",
    "ls -la; rm x",
    "cat -la a.txt",
    "ls -Path:src",
    "ls -Path a -Path .env",
    "cat -TotalCount -Path .env",
    "ls -Force, .env",
    "cat a.txt b.txt",
    "ls -ErrorAction Inquire",
    "ls |",
    "| ls",
    "",
  ])("asks about %j", (command) => {
    expect(parseReadOnlyPowerShellCommand(command)).toBeNull();
  });

  it("names the files whose contents come out, not the ones only listed", () => {
    expect(parseReadOnlyPowerShellCommand("ls .env")).toMatchObject({ paths: [".env"], reads: [] });
    expect(parseReadOnlyPowerShellCommand("cat a.ts, .env; Test-Path c")?.reads).toEqual([
      "a.ts",
      ".env",
    ]);
    // Without names, the first word is the pattern and the second the file.
    expect(parseReadOnlyPowerShellCommand("sls /etc/a .env")?.reads).toEqual([".env"]);
    expect(parseReadOnlyPowerShellCommand("sls -Path a.ts /etc/a")?.reads).toEqual(["a.ts"]);
    expect(parseReadOnlyPowerShellCommand("gc -LiteralPath '.e''nv'")?.reads).toEqual([".e'nv"]);
  });

  it.skipIf(process.platform !== "win32")(
    "reads commands the way Windows PowerShell does",
    { timeout: 60_000 },
    () => {
      // PowerShell's own parser says which command each name is, whether it
      // takes the options, and which files they give it.
      const script = `
        $ErrorActionPreference = 'Stop'
        $results = foreach ($command in ($env:COMMANDS | ConvertFrom-Json)) {
          $errors = $null
          $tree = [Management.Automation.Language.Parser]::ParseInput($command, [ref]$null, [ref]$errors)
          $problems = @($errors | ForEach-Object { $_.Message })
          $paths = @()
          foreach ($call in $tree.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true)) {
            $found = Get-Command $call.GetCommandName()
            if ($found.CommandType -eq 'Alias') { $found = $found.ResolvedCommand }
            if ($found.CommandType -ne 'Cmdlet') { $problems += "$found is a $($found.CommandType)" }
            $bound = [Management.Automation.Language.StaticParameterBinder]::BindCommand($call, $true)
            $problems += @($bound.BindingExceptions.Values | ForEach-Object { $_.BindingException.Message })
            foreach ($name in 'Path', 'LiteralPath') {
              if (-not $bound.BoundParameters.ContainsKey($name)) { continue }
              $value = $bound.BoundParameters[$name].Value
              $items = if ($value -is [Management.Automation.Language.ArrayLiteralAst]) { $value.Elements } else { $value }
              $paths += @($items | ForEach-Object { $_.Value })
            }
          }
          @{ problems = $problems; paths = $paths }
        }
        ConvertTo-Json @($results) -Depth 4 -Compress
      `;
      // Windows PowerShell has no `&&` or `||` and says so instead of running it.
      const known = LOOKS_AROUND.filter((command) => !command.includes("&&"));
      const commands = [...known, ...RUNS_NOTHING];
      const run = spawnSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        { env: { ...process.env, COMMANDS: JSON.stringify(commands) }, encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
      const results: ReadonlyArray<{ readonly problems: ReadonlyArray<string> }> = JSON.parse(
        run.stdout,
      );
      for (const { problems } of results.slice(known.length)) expect(problems).not.toEqual([]);
      expect(results.slice(0, known.length)).toEqual(
        known.map((command) => ({
          problems: [],
          paths: parseReadOnlyPowerShellCommand(command)?.paths,
        })),
      );
    },
  );
});

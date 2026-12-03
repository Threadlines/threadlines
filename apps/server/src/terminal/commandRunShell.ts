/**
 * Shell side of running a suggested command from the chat
 * (docs/terminal-command-runs.md).
 *
 * A `run` spawns the user's shell with a small wrapper instead of typing into
 * a prompt: the wrapper shows the command line, marks where its output starts,
 * evaluates it in a subshell, prints an OSC marker carrying the run id and
 * exit status, then execs a normal interactive shell so the tab carries on.
 * The command and run id travel in environment variables the wrapper removes
 * before anything else runs.
 */
import xtermHeadless from "@xterm/headless";

const { Terminal: HeadlessTerminal } = xtermHeadless;

/**
 * OSC number of the run markers: `ESC ] 6973 ; <run id> ; start BEL` where a
 * `run`'s output begins, `ESC ] 6973 ; <run id> ; <status> BEL` at its end,
 * and `ESC ] 6973 ; <run id> ; ready:<key> BEL` when a PowerShell `insert`
 * hook is armed on an unbound PSReadLine function key.
 */
export const COMMAND_RUN_MARKER_OSC = "6973";
export const COMMAND_RUN_ENV = {
  command: "THREADLINES_RUN_COMMAND",
  runId: "THREADLINES_RUN_ID",
  shell: "THREADLINES_RUN_SHELL",
} as const;

/** Function keys `POWERSHELL_COMMAND_INSERT_WRAPPER` may pick from, and their VT sequences. */
export const POWERSHELL_COMMAND_INSERT_TRIGGERS = {
  F12: "\u001b[24~",
  F11: "\u001b[23~",
  F10: "\u001b[21~",
  F9: "\u001b[20~",
  F6: "\u001b[17~",
  F5: "\u001b[15~",
} as const;

type PowerShellInsertKey = keyof typeof POWERSHELL_COMMAND_INSERT_TRIGGERS;

/** Raw output kept per run before rendering; the end is what matters. */
export const COMMAND_RUN_CAPTURE_LIMIT = 512 * 1024;
/** Rendered output kept for the agent, from the end. */
export const COMMAND_RUN_OUTPUT_LIMIT = 16_000;

export type CommandRunMarker =
  | { readonly kind: "start"; readonly runId: string }
  | { readonly kind: "insertReady"; readonly runId: string; readonly trigger: string }
  | { readonly kind: "end"; readonly runId: string; readonly exitCode: number | null };

/** The run marker in an OSC's content, or null for any other OSC. */
export function parseCommandRunMarker(content: string): CommandRunMarker | null {
  const match = /^6973;([^;]+);(start|ready:(F12|F11|F10|F9|F6|F5)|-?\d+)?$/.exec(content);
  if (!match) return null;
  if (match[2] === "start") return { kind: "start", runId: match[1]! };
  if (match[3] !== undefined) {
    return {
      kind: "insertReady",
      runId: match[1]!,
      trigger: POWERSHELL_COMMAND_INSERT_TRIGGERS[match[3] as PowerShellInsertKey],
    };
  }
  const exitCode = match[2] === undefined ? null : Number.parseInt(match[2], 10);
  return { kind: "end", runId: match[1]!, exitCode: Number.isFinite(exitCode) ? exitCode : null };
}

function posixQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * POSIX wrapper. The wrapper shell ignores Ctrl+C and Ctrl+\ (`trap :`), so
 * an interrupt ends only the subshell running the command (status 130) and
 * the marker still prints. The subshell ignores Ctrl+Z: without job control
 * a stopped command could never be resumed.
 */
export function posixCommandRunWrapper(afterShellArgs: ReadonlyArray<string>): string {
  const execArgs = afterShellArgs.map(posixQuote).join(" ");
  return [
    `__tl_cmd=$${COMMAND_RUN_ENV.command}; __tl_id=$${COMMAND_RUN_ENV.runId}; __tl_sh=$${COMMAND_RUN_ENV.shell}`,
    `unset ${COMMAND_RUN_ENV.command} ${COMMAND_RUN_ENV.runId} ${COMMAND_RUN_ENV.shell}`,
    "trap : INT QUIT",
    // The command line, dimmed, as if typed at a prompt; its output starts after it.
    `printf '\\033[2m$ %s\\033[22m\\n' "$__tl_cmd"`,
    `printf '\\033]${COMMAND_RUN_MARKER_OSC};%s;start\\007' "$__tl_id"`,
    `( trap - INT QUIT; trap '' TSTP; eval "$__tl_cmd" )`,
    "__tl_status=$?",
    `printf '\\033]${COMMAND_RUN_MARKER_OSC};%s;%s\\007' "$__tl_id" "$__tl_status"`,
    "unset __tl_cmd __tl_id __tl_status",
    `exec "$__tl_sh"${execArgs.length > 0 ? ` ${execArgs}` : ""}`,
  ].join("\n");
}

/**
 * PowerShell wrapper, appended to the prompt hook of a `-NoExit -Command`
 * shell, which stays interactive afterwards. Ctrl+C stops the whole script,
 * so no marker prints; the next prompt marker then ends the run instead.
 */
export const POWERSHELL_COMMAND_RUN_WRAPPER = [
  `$__tl_cmd = $env:${COMMAND_RUN_ENV.command}`,
  `$__tl_id = $env:${COMMAND_RUN_ENV.runId}`,
  `Remove-Item Env:${COMMAND_RUN_ENV.command}, Env:${COMMAND_RUN_ENV.runId}, Env:${COMMAND_RUN_ENV.shell} -ErrorAction SilentlyContinue`,
  "[Console]::Write(([char]27).ToString() + '[2mPS> ' + $__tl_cmd + ([char]27).ToString() + '[22m' + [Environment]::NewLine)",
  `[Console]::Write(([char]27).ToString() + ']${COMMAND_RUN_MARKER_OSC};' + $__tl_id + ';start' + ([char]7).ToString())`,
  "$global:LASTEXITCODE = 0",
  "$__tl_ok = $true",
  "try { Invoke-Expression $__tl_cmd; $__tl_ok = $? } catch { Write-Error $_; $__tl_ok = $false }",
  "$__tl_status = if ($global:LASTEXITCODE -ne 0) { $global:LASTEXITCODE } elseif ($__tl_ok) { 0 } else { 1 }",
  `[Console]::Write(([char]27).ToString() + ']${COMMAND_RUN_MARKER_OSC};' + $__tl_id + ';' + $__tl_status + ([char]7).ToString())`,
  "Remove-Variable __tl_cmd, __tl_id, __tl_ok, __tl_status -ErrorAction SilentlyContinue",
].join("; ");

/**
 * PowerShell `insert` hook, appended to `POWERSHELL_PROMPT_HOOK` for multi-line
 * or tab-containing commands. Windows ConPTY with PSReadLine does not emit
 * bracketed paste (`ESC[?2004h`), so writing newlines straight to the PTY would
 * execute each line. Instead, this reads the command from the environment,
 * picks an unbound function key so existing user bindings stay untouched, binds
 * a one-shot PSReadLine handler that inserts the command into the prompt buffer
 * without executing it (then unbinds itself), and prints a `ready:<key>` marker
 * so the server sends that key once the first prompt is up. Single quotes only
 * so Windows command-line argument quoting never alters it.
 */
const POWERSHELL_INSERT_KEY_LIST = Object.keys(POWERSHELL_COMMAND_INSERT_TRIGGERS)
  .map((key) => `'${key}'`)
  .join(",");

export const POWERSHELL_COMMAND_INSERT_WRAPPER = [
  `$global:__tl_icmd = $env:${COMMAND_RUN_ENV.command};`,
  `$__tl_iid = $env:${COMMAND_RUN_ENV.runId};`,
  `Remove-Item Env:${COMMAND_RUN_ENV.command}, Env:${COMMAND_RUN_ENV.runId} -ErrorAction SilentlyContinue;`,
  "if ($null -ne $global:__tl_icmd) {",
  "$global:__tl_icmd = $global:__tl_icmd.Replace(([char]13).ToString() + ([char]10).ToString(), ([char]10).ToString()).Replace(([char]13).ToString(), ([char]10).ToString());",
  "try {",
  "if (-not (Get-Module PSReadLine)) { Import-Module PSReadLine -ErrorAction Stop 3>$null };",
  "if ($null -eq ('Microsoft.PowerShell.PSConsoleReadLine' -as [type])) { throw };",
  "$__tl_bound = @(Get-PSReadLineKeyHandler -Bound -ErrorAction SilentlyContinue | ForEach-Object { $_.Key });",
  `$global:__tl_ikey = @(${POWERSHELL_INSERT_KEY_LIST}) | Where-Object { $k = $_; -not ($__tl_bound | Where-Object { $_ -eq $k -or $_ -like ($k + ',*') }) } | Select-Object -First 1;`,
  "if ($null -eq $global:__tl_ikey) { throw };",
  "Set-PSReadLineKeyHandler -Chord $global:__tl_ikey -ScriptBlock {",
  "if (Test-Path Variable:global:__tl_icmd) {",
  "$c = $global:__tl_icmd;",
  "$k = if (Test-Path Variable:global:__tl_ikey) { $global:__tl_ikey } else { $null };",
  "Remove-Variable __tl_icmd, __tl_ikey -Scope Global -ErrorAction SilentlyContinue;",
  "if ($null -ne $k -and (Get-Command Remove-PSReadLineKeyHandler -ErrorAction SilentlyContinue)) { Remove-PSReadLineKeyHandler -Chord $k -ErrorAction SilentlyContinue };",
  "if ($null -ne $c) { [Microsoft.PowerShell.PSConsoleReadLine]::Insert($c) }",
  "}",
  "};",
  `[Console]::Write(([char]27).ToString() + ']${COMMAND_RUN_MARKER_OSC};' + $__tl_iid + ';ready:' + $global:__tl_ikey + ([char]7).ToString())`,
  "} catch {",
  "Remove-Variable __tl_icmd, __tl_ikey -Scope Global -ErrorAction SilentlyContinue",
  "}",
  "};",
  "Remove-Variable __tl_iid, __tl_bound -ErrorAction SilentlyContinue",
].join(" ");

/**
 * What a terminal printed, as a person reads it afterwards: redraws collapse
 * to their last frame, colors drop, a full-screen program leaves only what it
 * left on the normal screen, and wrapped lines join.
 */
export function renderTerminalText(raw: string, cols: number): Promise<string> {
  const lineCount = raw.split("\n").length;
  const terminal = new HeadlessTerminal({
    cols: Math.max(20, Math.min(cols, 500)),
    rows: 24,
    scrollback: Math.min(Math.max(lineCount * 2, 100), 50_000),
    allowProposedApi: true,
  });
  return new Promise<string>((resolve) => {
    terminal.write(raw, () => {
      const buffer = terminal.buffer.active;
      const lines: string[] = [];
      for (let index = 0; index < buffer.length; index += 1) {
        const line = buffer.getLine(index);
        if (!line) continue;
        const text = line.translateToString(true);
        if (line.isWrapped && lines.length > 0) {
          lines[lines.length - 1] += text;
        } else {
          lines.push(text);
        }
      }
      terminal.dispose();
      while (lines.length > 0 && lines.at(-1)!.trim().length === 0) lines.pop();
      while (lines.length > 0 && lines[0]!.trim().length === 0) lines.shift();
      resolve(lines.map((line) => line.trimEnd()).join("\n"));
    });
  });
}

/** Keeps the end of long output, where results and errors are, and says what was cut. */
export function clipCommandOutput(text: string, clippedBefore: boolean): string {
  if (text.length <= COMMAND_RUN_OUTPUT_LIMIT && !clippedBefore) return text;
  const tail =
    text.length > COMMAND_RUN_OUTPUT_LIMIT ? text.slice(-COMMAND_RUN_OUTPUT_LIMIT) : text;
  const firstBreak = tail.indexOf("\n");
  const whole =
    text.length > COMMAND_RUN_OUTPUT_LIMIT && firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail;
  return `(earlier output cut)\n${whole}`;
}

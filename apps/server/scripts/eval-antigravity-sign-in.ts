/**
 * Signs Antigravity in for evals, once, with a Google account:
 *
 *   node scripts/eval-antigravity-sign-in.ts
 *
 * It installs the eval's own copy of Google's CLI if there is none, then opens
 * Google's sign-in page in this computer's browser and prints its link. The
 * page reports back to the CLI on this computer, so there is no code to copy,
 * and the link works only here. `--no-open` prints the link without opening
 * it. The developer's own Antigravity sign-in is not read or changed.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { createInterface } from "node:readline";

import * as Effect from "effect/Effect";

import {
  EVAL_ANTIGRAVITY_PATHS,
  EVAL_ANTIGRAVITY_SIGN_IN,
  evalAntigravityProblem,
  evalAntigravityProgram,
} from "../evals/toolUse/antigravity.ts";
import { antigravityEnvironment } from "../src/provider/antigravity/AntigravityProfile.ts";
import { antigravityLaunchArgs } from "../src/provider/antigravity/AntigravityRelease.ts";
import { writeAntigravityProfileSettings } from "../src/provider/antigravity/AntigravitySignInMethod.ts";

const say = (text: string) => void process.stdout.write(`${text}\n`);
const { profileDir, tempRoot } = EVAL_ANTIGRAVITY_PATHS;
const openPage = !process.argv.includes("--no-open");

say("Getting Antigravity ready. The first time downloads about 110 MB.");
const installed = await Effect.runPromise(evalAntigravityProgram({ update: false }));
await Effect.runPromise(writeAntigravityProfileSettings(profileDir, EVAL_ANTIGRAVITY_SIGN_IN));

const tempDir = nodePath.join(tempRoot, "sign-in");
fs.rmSync(tempDir, { recursive: true, force: true });
fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });

// The CLI opens its pages with the system's opener and doesn't print them, so
// this stands in for the opener: it notes each page, then opens it.
const pagesFile = nodePath.join(tempDir, "pages");
const openers = nodePath.join(tempDir, "bin");
fs.mkdirSync(openers);
for (const [name, real] of [
  ["open", "/usr/bin/open"],
  ["xdg-open", "/usr/bin/xdg-open"],
]) {
  fs.writeFileSync(
    nodePath.join(openers, name!),
    `#!/bin/sh
printf '%s\\n' "$1" >> '${pagesFile}'
case "$1" in
  http://127.0.0.1:*) ${openPage ? "" : "exit 0"} ;;
esac
exec ${real} "$@"
`,
    { mode: 0o755 },
  );
}

const env = antigravityEnvironment({
  base: process.env,
  profileDir,
  tempDir,
  platform: process.platform,
});
// Threadlines always tells the CLI it is on SSH, which turns this route off.
if (!process.env.SSH_CONNECTION?.trim()) delete env.SSH_CONNECTION;
if (process.env.BROWSER === undefined) delete env.BROWSER;
else env.BROWSER = process.env.BROWSER;
env.PATH = `${openers}${nodePath.delimiter}${env.PATH ?? ""}`;

const child = spawn(installed.executable, antigravityLaunchArgs(profileDir), {
  cwd: profileDir,
  env,
  stdio: ["pipe", "pipe", "ignore"],
});
const closed = new Promise<undefined>((resolve) => child.once("close", () => resolve(undefined)));
const answers = new Map<number, (error: string | undefined) => void>();
createInterface({ input: child.stdout }).on("line", (line) => {
  if (!line.startsWith("{")) return;
  const message = JSON.parse(line) as { id?: number; error?: { message?: string } };
  if (message.id === undefined) return;
  answers.get(message.id)?.(message.error ? (message.error.message ?? "It failed.") : undefined);
});
let lastId = 0;
/** Sends one ACP request. Resolves to what went wrong, if anything. */
const request = (method: string, params: unknown) => {
  const id = ++lastId;
  const answered = new Promise<string | undefined>((resolve) => answers.set(id, resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return Promise.race([answered, closed.then(() => "Antigravity stopped.")]);
};

const showLink = setInterval(() => {
  const page = fs.existsSync(pagesFile) && fs.readFileSync(pagesFile, "utf8").split("\n")[0];
  if (!page) return;
  clearInterval(showLink);
  say(
    `\nOpen this link on this computer within five minutes and choose Continue with Google:\n\n  ${page}\n`,
  );
}, 200);

const refused =
  (await request("initialize", { protocolVersion: 1, clientCapabilities: {} })) ??
  (await request("authenticate", { methodId: EVAL_ANTIGRAVITY_SIGN_IN.method }));
clearInterval(showLink);
child.kill();
await closed;
fs.rmSync(tempDir, { recursive: true, force: true });

const problem = refused ?? (await Effect.runPromise(evalAntigravityProblem));
say(problem === null ? "Signed in for evals." : `That didn't sign in. ${problem}`);
process.exitCode = problem === null ? 0 : 1;

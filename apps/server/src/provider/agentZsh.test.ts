import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { agentZshEnvironment, writeAgentZsh } from "./agentZsh.ts";
import { codexAppServerArgs, codexSideAnswerAppServerArgs } from "./codexAppServerArgs.ts";

const ZSH = "/bin/zsh";
const folders: string[] = [];
const folder = () => {
  const made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-zsh-")));
  folders.push(made);
  return made;
};
afterEach(() => {
  for (const made of folders.splice(0)) fs.rmSync(made, { recursive: true, force: true });
});

describe("agentZsh", () => {
  // Linux runners may have no zsh.
  it.skipIf(!fs.existsSync(ZSH))(
    "runs a command whose pattern matches nothing, with the user's own files loaded",
    () => {
      const [ours, home, own, work] = [folder(), folder(), folder(), folder()];
      writeAgentZsh(ours);
      fs.writeFileSync(path.join(home, ".zshenv"), "export FROM=home\n");
      fs.writeFileSync(path.join(own, ".zshenv"), "export FROM=own\n");
      fs.writeFileSync(path.join(own, ".zprofile"), "export PROFILE=own\n");
      fs.writeFileSync(path.join(work, "README.md"), "Invoices\n");
      const run = (command: string, base: NodeJS.ProcessEnv) =>
        execFileSync(ZSH, ["-lc", command], {
          cwd: work,
          encoding: "utf8",
          env: { ...base, ...agentZshEnvironment(ours, base) },
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();

      const base = { HOME: home, PATH: "/usr/bin:/bin" };
      expect(run("grep -l Invoices README.md docs/*.md; true", base)).toBe("README.md");
      expect(run('echo "$FROM [$ZDOTDIR]"', base)).toBe("home []");
      // A user who keeps their zsh files elsewhere, and a script of theirs.
      const elsewhere = { ...base, ZDOTDIR: own };
      expect(run('echo "$FROM $PROFILE $ZDOTDIR"', elsewhere)).toBe(`own own ${own}`);
      expect(run(`${ZSH} -c '[[ -o nomatch ]] && echo as zsh has it'`, elsewhere)).toBe(
        "as zsh has it",
      );
      // The same for a script no zsh of ours started.
      const script = path.join(work, "release.zsh");
      fs.writeFileSync(script, `#!${ZSH}\n[[ -o nomatch ]] && echo as zsh has it\n`, {
        mode: 0o755,
      });
      const env = { ...base, ...agentZshEnvironment(ours, base) };
      expect(execFileSync(script, { cwd: work, encoding: "utf8", env })).toBe("as zsh has it\n");
    },
  );

  it.skipIf(!fs.existsSync(ZSH))("reaches the second zsh Codex runs a command in", () => {
    const [state, own, work] = [folder(), folder(), folder()];
    const ours = path.join(state, "agent-zsh");
    writeAgentZsh(ours);
    fs.writeFileSync(path.join(own, ".zshenv"), "export FROM=own\n");
    // Codex 0.180's wrapper: a saved copy of the user's shell, then the
    // variables its settings name, then the command in a zsh of its own.
    const saved = path.join(work, "shell_snapshots", "thread.sh");
    fs.mkdirSync(path.dirname(saved));
    fs.writeFileSync(saved, `export ZDOTDIR=${own}\n`);
    const env = { HOME: work, PATH: "/usr/bin:/bin", ZDOTDIR: own };
    const started = { ...env, ...agentZshEnvironment(ours, env) };
    const named = `shell_environment_policy.set.ZDOTDIR="${ours}"`;
    expect(codexAppServerArgs({ environment: started })).toContain(named);
    expect(codexSideAnswerAppServerArgs({ environment: started, kind: "ask" })).toContain(named);
    const run = (command: string) =>
      execFileSync(
        ZSH,
        [
          "-c",
          `kept="$ZDOTDIR"\n. '${saved}'\nexport ZDOTDIR="$kept"\n\nexec '${ZSH}' -c '${command}'`,
        ],
        { cwd: work, encoding: "utf8", env: started },
      ).trim();
    expect(run('echo docs/*.md "$FROM $ZDOTDIR"')).toBe(`docs/*.md own ${own}`);
    expect(run(`${ZSH} -c "[[ -o nomatch ]] && echo as zsh has it"`)).toBe("as zsh has it");
  });

  it("changes nothing once its file is gone, so the user's own files still load", () => {
    const ours = folder();
    writeAgentZsh(ours);
    fs.rmSync(path.join(ours, ".zshenv"));
    expect(agentZshEnvironment(ours, { ZDOTDIR: "/home/sam/zsh" })).toEqual({});
  });
});

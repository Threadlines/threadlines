// @effect-diagnostics nodeBuiltinImport:off - builds fake homes and projects on disk
import * as NodeFS from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { listAntigravitySkillsNow as listInProfile } from "./AntigravitySkills.ts";
import { shareAntigravityUserConfigNow } from "./AntigravityUserConfig.ts";

const symlinkDir = (target: string, dest: string) =>
  NodeFS.symlink(target, dest, process.platform === "win32" ? "junction" : "dir");

/** Lists as a status check does: the profile is prepared first, then read through. */
async function listAntigravitySkillsNow(workspace: {
  readonly cwd: string;
  readonly userHome: string;
  readonly profileDir: string;
  readonly includeHomeAgentsSkills?: boolean;
  readonly expandHomeInManifests?: boolean;
}) {
  await shareAntigravityUserConfigNow({ ...workspace, platform: process.platform });
  return listInProfile(workspace);
}

const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => NodeFS.rm(root, { recursive: true })));
});

async function makeWorkspace() {
  const root = await NodeFS.realpath(await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-skills-")));
  roots.push(root);
  const userHome = path.join(root, "home");
  const cwd = path.join(root, "repo", "app");
  await NodeFS.mkdir(path.join(root, "repo", ".git"), { recursive: true });
  await NodeFS.mkdir(cwd, { recursive: true });
  return {
    root,
    userHome,
    cwd,
    repo: path.join(root, "repo"),
    gemini: path.join(userHome, ".gemini"),
    profileDir: path.join(root, "profile"),
  };
}

async function writeFile(file: string, content: string) {
  await NodeFS.mkdir(path.dirname(file), { recursive: true });
  await NodeFS.writeFile(file, content);
  return file;
}

const writeSkill = (dir: string, name: string | undefined, description?: string) =>
  writeFile(
    path.join(dir, "SKILL.md"),
    `---\n${name === undefined ? "" : `name: ${name}\n`}${description ? `description: ${description}\n` : ""}---\n# Body\n`,
  );

const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));

const names = (skills: ReadonlyArray<{ readonly name: string }>) => skills.map((s) => s.name);

describe("listAntigravitySkillsNow", () => {
  it("reads name, description, path and scope from each place the agent looks", async () => {
    const w = await makeWorkspace();
    const review = await writeSkill(
      path.join(w.gemini, "config", "skills", "review"),
      "review",
      "Review changes.",
    );
    await writeSkill(path.join(w.cwd, ".gemini", "skills", "a"), "gemini-project");
    await writeSkill(path.join(w.gemini, "antigravity-cli", "skills", "b"), "cli-global");
    await writeSkill(path.join(w.cwd, ".agents", "skills", "c"), "agents-project");
    await writeSkill(path.join(w.cwd, ".agent", "skills", "d"), "legacy-project");
    // Antigravity 1.5.16+ also discovers user-global ~/.agents/skills.
    const homeAgents = await writeSkill(
      path.join(w.userHome, ".agents", "skills", "e"),
      "home-agents",
    );

    const { skills } = await listAntigravitySkillsNow(w);

    expect(names(skills)).toEqual([
      "agents-project",
      "cli-global",
      "gemini-project",
      "home-agents",
      "legacy-project",
      "review",
    ]);
    expect(skills.find((skill) => skill.name === "review")).toEqual({
      name: "review",
      description: "Review changes.",
      path: review,
      scope: "user",
      enabled: true,
    });
    expect(skills.find((skill) => skill.name === "agents-project")?.scope).toBe("project");
    expect(skills.find((skill) => skill.name === "home-agents")).toEqual({
      name: "home-agents",
      path: homeAgents,
      scope: "user",
      enabled: true,
    });

    // Older binaries (< 1.5.16) skip ~/.agents/skills.
    const older = await listAntigravitySkillsNow({ ...w, includeHomeAgentsSkills: false });
    expect(names(older.skills)).not.toContain("home-agents");
  });

  it("keeps the first copy of a name in the agent's own order", async () => {
    const w = await makeWorkspace();
    const order = [
      path.join(w.gemini, "config", "skills"),
      path.join(w.cwd, ".gemini", "skills"),
      path.join(w.gemini, "antigravity-cli", "skills"),
      path.join(w.cwd, ".agents", "skills"),
      path.join(w.cwd, ".agent", "skills"),
      path.join(w.userHome, ".agents", "skills"),
    ];
    for (const [index, root] of order.entries()) {
      await writeSkill(path.join(root, `copy-${index}`), "review", `Copy ${index}.`);
    }
    for (const root of order) {
      const { skills } = await listAntigravitySkillsNow(w);
      expect(skills).toHaveLength(1);
      expect(path.dirname(path.dirname(skills[0]!.path))).toBe(root);
      await NodeFS.rm(root, { recursive: true });
    }
  });

  it("preserves the ~/.agents/skills path when a skill is symlinked from elsewhere", async () => {
    const w = await makeWorkspace();
    const sharedSource = path.join(w.root, "dotfiles", "my-skill");
    await writeSkill(sharedSource, "linked-home-skill", "From dotfiles.");
    const linkDir = path.join(w.userHome, ".agents", "skills", "my-skill");
    await NodeFS.mkdir(path.dirname(linkDir), { recursive: true });
    await symlinkDir(sharedSource, linkDir);

    const { skills } = await listAntigravitySkillsNow(w);
    expect(skills).toEqual([
      {
        name: "linked-home-skill",
        description: "From dotfiles.",
        path: path.join(linkDir, "SKILL.md"),
        scope: "user",
        enabled: true,
      },
    ]);
  });

  it("treats a root with its own SKILL.md as one skill, names a nameless skill after its folder", async () => {
    const w = await makeWorkspace();
    const root = path.join(w.cwd, ".agents", "skills");
    await writeSkill(root, "root-skill");
    await writeSkill(path.join(root, "child"), "child-skill");
    await writeSkill(path.join(w.gemini, "config", "skills", "nameless"), undefined, "No name.");
    await writeFile(
      path.join(w.gemini, "config", "skills", "broken", "SKILL.md"),
      "---\nname: [x\n---\n",
    );
    await writeFile(
      path.join(w.gemini, "config", "skills", "plain", "SKILL.md"),
      "no front matter",
    );
    await writeSkill(path.join(w.gemini, "config", "skills", "deep", "nested"), "too-deep");

    expect(names((await listAntigravitySkillsNow(w)).skills)).toEqual(["nameless", "root-skill"]);
  });

  it("follows skills.json: inherits, literal include_only and exclude, null lists, and 1.5.30+ ~ expansion", async () => {
    const w = await makeWorkspace();
    const shared = path.join(w.userHome, "shared-skills");
    await writeSkill(path.join(shared, "yagni"), "yagni", "Keep it simple.");
    await writeSkill(path.join(shared, "experimental-draft"), "experimental-draft");
    await writeSkill(path.join(shared, "dropped"), "dropped");
    await writeSkill(path.join(shared, "category", "nested"), "nested");
    const inherited = path.join(w.userHome, "inherited-skills");
    await writeSkill(path.join(inherited, "linter"), "linter");
    await writeSkill(path.join(inherited, "lint-draft"), "lint-draft");
    await writeSkill(path.join(inherited, "skipped"), "skipped");
    await writeSkill(path.join(w.userHome, "tilde-skills", "tilde"), "tilde");
    // 1.5.31: `~name` entries stay literal relative paths rather than expanding to userHome.
    await writeSkill(path.join(w.userHome, "backup", "wrong-tilde"), "wrong-tilde");
    await writeSkill(
      path.join(w.profileDir, "config", "~backup", "literal-tilde"),
      "literal-tilde",
    );

    const globalManifest = path.join(w.gemini, "config", "skills.json");
    const inheritedManifest = path.join(w.userHome, "shared-skills.json");
    await writeJson(inheritedManifest, {
      // A loop back to the first manifest is read once.
      inherits: [{ path: globalManifest }],
      entries: [{ path: inherited }],
    });
    await writeJson(globalManifest, {
      inherits: [{ path: inheritedManifest, include_only: ["linter", "lint-.*"] }],
      entries: [
        { path: shared, exclude: ["experimental-.*", "dropped"], include_only: null },
        { path: shared, include_only: ["category/nested"] },
        { path: "~/tilde-skills" },
        { path: "~backup" },
      ],
    });

    expect(names((await listAntigravitySkillsNow(w)).skills)).toEqual([
      "experimental-draft",
      "linter",
      "literal-tilde",
      "nested",
      "tilde",
      "yagni",
    ]);

    // Older binaries (< 1.5.30) do not expand leading `~` in manifests.
    expect(
      names((await listAntigravitySkillsNow({ ...w, expandHomeInManifests: false })).skills),
    ).toEqual(["experimental-draft", "linter", "literal-tilde", "nested", "yagni"]);
  });

  it("reads project manifests up to the repository root, and only inside it", async () => {
    const w = await makeWorkspace();
    await writeSkill(path.join(w.repo, "tools", "skills", "deploy"), "deploy");
    await writeSkill(path.join(w.repo, "tools", "skills", "internal"), "internal");
    await writeSkill(path.join(w.cwd, "local", "here"), "here");
    await writeSkill(path.join(w.userHome, "tilde-outside", "home-escape"), "home-escape");
    const outside = path.join(w.root, "outside");
    await writeSkill(path.join(outside, "escape"), "escape");
    await symlinkDir(outside, path.join(w.repo, "linked-out"));

    await writeJson(path.join(w.cwd, ".agents", "skills.json"), {
      entries: null,
      inherits: [{ path: "../workspace-skills.json", include_only: null }],
    });
    await writeJson(path.join(w.repo, "workspace-skills.json"), {
      inherits: null,
      entries: [
        { path: "tools/skills/deploy/SKILL.md", exclude: null },
        { path: "tools/skills/internal/SKILL.md", exclude: ["internal"] },
      ],
    });
    // A parent's manifest counts; paths resolve against its own folder, and ~ stays confined.
    await writeJson(path.join(w.repo, ".agents", "skills.json"), {
      entries: [
        { path: "app/local" },
        { path: outside },
        { path: "linked-out" },
        { path: "../outside" },
        { path: "~/tilde-outside" },
      ],
    });
    // Above the repository root: not read.
    await writeJson(path.join(w.root, ".agents", "skills.json"), { entries: [{ path: outside }] });

    expect(names((await listAntigravitySkillsNow(w)).skills)).toEqual(["deploy", "here"]);
  });

  it("detects pure .jj repository roots and secondary jj workspaces when walking project manifests", async () => {
    const root = await NodeFS.realpath(await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-jj-")));
    roots.push(root);
    const userHome = path.join(root, "home");
    const profileDir = path.join(root, "profile");

    // Primary non-colocated .jj repo (no .git), plus an unrelated empty .jj folder below it.
    const jjRepo = path.join(root, "jj-repo");
    const jjCwd = path.join(jjRepo, "packages", "web");
    await NodeFS.mkdir(path.join(jjRepo, ".jj", "repo", "store"), { recursive: true });
    await NodeFS.mkdir(path.join(jjRepo, "packages", ".jj"), { recursive: true });
    await NodeFS.mkdir(jjCwd, { recursive: true });
    await writeSkill(path.join(jjRepo, "shared", "jj-root-skill"), "jj-root-skill");
    await writeJson(path.join(jjRepo, ".agents", "skills.json"), {
      entries: [{ path: "shared" }],
    });
    // Above the .jj root: must not be read.
    await writeSkill(path.join(root, "above", "above-jj"), "above-jj");
    await writeJson(path.join(root, ".agents", "skills.json"), {
      entries: [{ path: "above" }],
    });

    const primary = await listAntigravitySkillsNow({ cwd: jjCwd, userHome, profileDir });
    expect(names(primary.skills)).toEqual(["jj-root-skill"]);

    // Secondary jj workspace (`.jj/repo` is a pointer file, no .git).
    const secondary = path.join(root, "jj-secondary");
    const secondaryCwd = path.join(secondary, "nested");
    await NodeFS.mkdir(path.join(secondary, ".jj"), { recursive: true });
    await writeFile(path.join(secondary, ".jj", "repo"), path.join(jjRepo, ".jj", "repo"));
    await NodeFS.mkdir(secondaryCwd, { recursive: true });
    await writeSkill(path.join(secondary, "ws-skills", "secondary-skill"), "secondary-skill");
    await writeJson(path.join(secondary, ".agents", "skills.json"), {
      entries: [{ path: "ws-skills" }],
    });

    const secondaryListing = await listAntigravitySkillsNow({
      cwd: secondaryCwd,
      userHome,
      profileDir,
    });
    expect(names(secondaryListing.skills)).toEqual(["secondary-skill"]);
  });

  it("lists skills of plugins installed in the profile unless turned off", async () => {
    const w = await makeWorkspace();
    const plugins = path.join(w.profileDir, "config", "plugins");
    await writeSkill(path.join(plugins, "demo", "skills", "demo-skill"), "demo-skill");
    await writeSkill(path.join(plugins, "off", "skills", "off-skill"), "off-skill");
    await writeJson(path.join(w.profileDir, "config", "config.json"), {
      plugins: { off: { enabled: false } },
    });

    expect(names((await listAntigravitySkillsNow(w)).skills)).toEqual(["demo-skill"]);
  });

  it("stops at its deadline, and the lister then answers with the last complete list", async () => {
    const w = await makeWorkspace();
    await writeSkill(path.join(w.gemini, "config", "skills", "review"), "review");
    await shareAntigravityUserConfigNow({ ...w, platform: process.platform });
    expect(await listInProfile(w, { timeLimitMs: -1 })).toEqual({ skills: [], truncated: true });
  });

  it("never lists or opens a project skill that leads outside the project", async () => {
    const w = await makeWorkspace();
    const outside = path.join(w.root, "outside");
    await writeSkill(path.join(outside, "escape"), "escape");
    await writeSkill(path.join(outside, "whole-root", "inner"), "inner");
    await writeSkill(path.join(w.cwd, ".agents", "skills", "inside"), "inside");
    await symlinkDir(path.join(outside, "escape"), path.join(w.cwd, ".agents", "skills", "escape"));
    await NodeFS.mkdir(path.join(w.cwd, ".gemini"), { recursive: true });
    await symlinkDir(path.join(outside, "whole-root"), path.join(w.cwd, ".gemini", "skills"));
    // A manifest folder inside the project with a linked child.
    const listed = path.join(w.repo, "listed");
    await writeSkill(path.join(listed, "fine"), "fine");
    await symlinkDir(path.join(outside, "escape"), path.join(listed, "linked"));
    await writeJson(path.join(w.repo, ".agents", "skills.json"), { entries: [{ path: "listed" }] });

    const listing = await listAntigravitySkillsNow(w);
    expect(names(listing.skills)).toEqual(["fine", "inside"]);
    expect(listing.truncated).toBe(false);
  });

  it("lists what the agent sees through its profile, not the user's folder beside it", async () => {
    const w = await makeWorkspace();
    await writeSkill(path.join(w.gemini, "config", "skills", "deploy"), "deploy");
    // The agent's own skills folder in the profile, which sharing leaves alone.
    await writeSkill(path.join(w.profileDir, "config", "skills", "local-review"), "local-review");
    expect(names((await listAntigravitySkillsNow(w)).skills)).toEqual(["local-review"]);

    // On Windows skills.json is a copy, so a path relative to it leads where
    // the copy is, as it does for the agent.
    const v = await makeWorkspace();
    await writeSkill(path.join(v.gemini, "shared", "sibling"), "sibling");
    await writeJson(path.join(v.gemini, "config", "skills.json"), {
      entries: [{ path: "../shared" }],
    });
    await shareAntigravityUserConfigNow({ ...v, platform: "win32" });
    expect(names((await listInProfile(v)).skills)).toEqual([]);
  });
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vite-plus/test";

import plugin from "../index.ts";

it("loads every Threadlines rule through the workspace lint command", ({ onTestFinished }) => {
  const root = join(import.meta.dirname, "../..");
  const dir = mkdtempSync(join(tmpdir(), "threadlines-oxlint-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  // Use real paths so the CLI checks filename filters on each platform.
  function fixture(filename: string, code: string) {
    const path = join(dir, filename);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, code);
    return path;
  }
  const files = [
    fixture(
      "apps/web/src/Sample.tsx",
      `import "./.repos/example";
       import { Schema } from "effect";
       import { Button } from "./Button";
       export const parse = (x: unknown) => Schema.decodeUnknownEffect(Schema.String)(x);
       resetTestPage();
       export const bad = <Button title="Test" className="sticky bg-background hover:bg-primary/90 animate-pulse text-muted-foreground/70 bg-amber-500 text-2xl tabular-nums" />;`,
    ),
    fixture(
      "apps/server/src/provider/pi/Sample.ts",
      'import "node:readline"; export const options = { shell: true };',
    ),
    fixture(
      "apps/marketing/src/Sample.tsx",
      'export const link = <a className="transition-all" />;',
    ),
  ];

  const vp = join(root, "node_modules/vite-plus/bin/vp");
  const result = spawnSync(process.execPath, [vp, "lint", "--format=json", ...files], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(1);
  const report: { diagnostics: { code?: string }[] } = JSON.parse(result.stdout);
  const codes = report.diagnostics.map((diagnostic) => diagnostic.code);
  for (const name of Object.keys(plugin.rules)) {
    expect(codes).toContain(`threadlines(${name})`);
  }
});

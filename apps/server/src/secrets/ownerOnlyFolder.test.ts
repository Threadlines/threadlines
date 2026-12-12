import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import { execFileSync, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";

import { restrictWindowsFolderToCurrentUser } from "./ownerOnlyFolder.ts";

it("rejects a file instead of changing its permissions", async () => {
  expect(await restrictWindowsFolderToCurrentUser(import.meta.filename)).toBe(false);
});

it.skipIf(process.platform !== "win32")(
  "repairs a stale Windows grant and keeps the original key",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "threadlines key test "));
    const folder = join(root, "secrets");
    mkdirSync(folder);
    const key = join(folder, "key.bin");
    const icacls = resolveWindowsSystemExecutable("icacls.exe");
    try {
      writeFileSync(key, "original");
      const fileId = statSync(key, { bigint: true }).ino;
      // The runner's temp folder can have explicit grants. Replace the entire
      // access list so only SYSTEM has access and the key inherits that grant.
      execFileSync(icacls, [key, "/reset"]);
      execFileSync(
        resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `
          $ErrorActionPreference = 'Stop'
          $acl = [IO.Directory]::GetAccessControl($env:TEST_FOLDER)
          $acl.SetSecurityDescriptorSddlForm('D:PAI(A;OICI;FA;;;SY)', [Security.AccessControl.AccessControlSections]::Access)
          [IO.Directory]::SetAccessControl($env:TEST_FOLDER, $acl)
          `,
        ],
        { env: { ...process.env, TEST_FOLDER: folder } },
      );
      const snapshot = join(root, "permissions.txt");
      execFileSync(icacls, [folder, "/save", snapshot, "/q"]);
      expect(readFileSync(snapshot, "utf16le")).toMatch(/D:P(?:AI)?\(A;OICI;FA;;;SY\)\r\n$/);
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      expect(statSync(key, { bigint: true }).ino).toBe(fileId);
      expect(readFileSync(key, "utf8")).toBe("original");
      writeFileSync(key, "updated");
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      expect(readFileSync(key, "utf8")).toBe("updated");

      const grants = execFileSync(
        resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `
          $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
          foreach ($path in $env:TEST_FOLDER, $env:TEST_KEY) {
            $acl = Get-Acl -LiteralPath $path
            foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
              if ($rule.AccessControlType -eq 'Allow') { $rule.IdentityReference -eq $user }
            }
          }
        `,
        ],
        { encoding: "utf8", env: { ...process.env, TEST_FOLDER: folder, TEST_KEY: key } },
      );
      expect(grants.trim().split(/\s+/)).toEqual(["True", "True"]);
    } finally {
      execFileSync(icacls, [folder, "/reset"]);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "rechecks permissions on restart and repairs a grant added between launches",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "threadlines restart "));
    const children: ChildProcess[] = [];
    const events = channel("child_process");
    const record = (event: unknown) => children.push((event as { process: ChildProcess }).process);
    const commands = () =>
      children.splice(0).map((child) => basename(child.spawnfile).toLowerCase());
    const icacls = resolveWindowsSystemExecutable("icacls.exe");
    events.subscribe(record);
    try {
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      commands();
      // Windows can serialize a built-in account as an alias such as LA.
      // The helper deliberately uses the full repair for non-numeric trustees.
      const snapshot = join(folder, "permissions.txt");
      execFileSync(icacls, [folder, "/save", snapshot, "/q"]);
      const alias = /;;;[A-Z]{2}\)/.test(readFileSync(snapshot, "utf16le"));
      const restart = alias
        ? ["icacls.exe", "powershell.exe", "whoami.exe"]
        : ["icacls.exe", "whoami.exe"];
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      expect(commands().sort()).toEqual(restart);
      execFileSync(icacls, [folder, "/grant", "*S-1-5-18:(OI)(CI)F"]);
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      expect(commands()).toContain("powershell.exe");
      expect(await restrictWindowsFolderToCurrentUser(folder)).toBe(true);
      expect(commands().sort()).toEqual(restart);
    } finally {
      events.unsubscribe(record);
      execFileSync(icacls, [folder, "/reset"]);
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

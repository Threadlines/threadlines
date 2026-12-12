import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Check the live ACL every time. Only an exact, protected grant to the process
// user can skip repair. icacls /save writes the name and DACL as UTF-16LE.
async function ensureSimpleAcl(folder: string): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "threadlines-acl-"));
  try {
    const run = (exe: string, args: string[]) =>
      exec(resolveWindowsSystemExecutable(exe), args, { windowsHide: true, timeout: 10_000 });
    const readAcl = async () => {
      const file = join(dir, "acl");
      await run("icacls.exe", [folder, "/save", file, "/q"]);
      return readFile(file, "utf16le");
    };
    const [acl, identity] = await Promise.all([
      readAcl(),
      run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).catch(() => null),
    ]);
    const sid = /,"(S-1-(?:\d+-)+\d+)"$/.exec(identity?.stdout.trim() ?? "")?.[1];
    if (!sid) return false;
    const prefix = basename(folder) + "\r\n";
    const expected = prefix + `D:PAI(A;OICI;FA;;;${sid})\r\n`;
    if (acl === expected) return true;

    // A new folder has only inherited entries (ID). Leave explicit rules
    // and unfamiliar formats to the full repair below.
    if (
      !acl.startsWith(prefix) ||
      !/^D:(?:AI)?(?:\(A;[A-Z]*ID;[^()\r\n]+\))+\r\n$/.test(acl.slice(prefix.length))
    ) {
      return false;
    }
    await run("icacls.exe", [folder, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]);
    return (await readAcl()) === expected;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Replace the grants in one write. A grant by username may have gone to a
// different account, and granting the right SID alone leaves that entry intact.
const restrict = `
$ErrorActionPreference = 'Stop'
$path = $env:THREADLINES_ACL_FOLDER
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [IO.Directory]::GetAccessControl($path)
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq 'Allow') { $acl.RemoveAccessRuleSpecific($rule) }
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
  $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
[IO.Directory]::SetAccessControl($path, $acl)
`;

export async function restrictWindowsFolderToCurrentUser(folder: string): Promise<boolean> {
  try {
    if (!(await lstat(folder)).isDirectory()) return false;
    if (!(await ensureSimpleAcl(folder).catch(() => false))) {
      await exec(
        resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", restrict],
        {
          env: { ...process.env, THREADLINES_ACL_FOLDER: folder },
          windowsHide: true,
          timeout: 10_000,
        },
      );
    }
    await readdir(folder);
    return true;
  } catch {
    return false;
  }
}

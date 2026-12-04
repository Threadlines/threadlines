import * as NodeOs from "node:os";

/** Runs a command and resolves whether it exited cleanly. */
export type FolderAclCommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
) => Promise<boolean>;

const runCommand: FolderAclCommandRunner = async (command, args) => {
  const { execFile } = await import("node:child_process");
  return new Promise<boolean>((resolve) => {
    execFile(command, [...args], { windowsHide: true, timeout: 10_000 }, (error) =>
      resolve(error === null),
    );
  });
};

/** The `icacls` arguments that leave `folder` to `user` alone. */
export function ownerOnlyIcaclsArgs(folder: string, user: string): ReadonlyArray<string> {
  // Drop inherited entries (a state folder outside the user profile can
  // inherit read access for every account), then give the user full control
  // of the folder and everything made in it.
  return [folder, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`];
}

/**
 * Makes a Windows folder owner-only with an ACL, as `chmod 0700` does
 * elsewhere (Windows ignores chmod). Resolves whether it worked.
 */
export async function restrictWindowsFolderToCurrentUser(
  folder: string,
  options: { readonly run?: FolderAclCommandRunner; readonly user?: string } = {},
): Promise<boolean> {
  const run = options.run ?? runCommand;
  const user = options.user ?? NodeOs.userInfo().username;
  return run("icacls", ownerOnlyIcaclsArgs(folder, user)).catch(() => false);
}

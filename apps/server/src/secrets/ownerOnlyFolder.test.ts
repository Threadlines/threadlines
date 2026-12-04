import { describe, expect, it } from "vitest";

import { ownerOnlyIcaclsArgs, restrictWindowsFolderToCurrentUser } from "./ownerOnlyFolder.ts";

describe("restrictWindowsFolderToCurrentUser", () => {
  it("drops inherited access and gives the user alone full control of the folder and its files", async () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const restricted = await restrictWindowsFolderToCurrentUser("C:\\state\\secrets", {
      user: "will",
      run: async (command, args) => {
        calls.push({ command, args });
        return true;
      },
    });

    expect(restricted).toBe(true);
    expect(calls).toEqual([
      {
        command: "icacls",
        args: ["C:\\state\\secrets", "/inheritance:r", "/grant:r", "will:(OI)(CI)F"],
      },
    ]);
    expect(ownerOnlyIcaclsArgs("C:\\state\\secrets", "will")).toEqual(calls[0]?.args);
  });

  it("reports failure when icacls fails or can't run", async () => {
    expect(
      await restrictWindowsFolderToCurrentUser("C:\\s", { user: "will", run: async () => false }),
    ).toBe(false);
    expect(
      await restrictWindowsFolderToCurrentUser("C:\\s", {
        user: "will",
        run: () => Promise.reject(new Error("spawn icacls ENOENT")),
      }),
    ).toBe(false);
  });
});

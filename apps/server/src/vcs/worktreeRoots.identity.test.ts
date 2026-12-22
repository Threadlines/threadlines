import { expect, it } from "vite-plus/test";

import { isSameFolderIdentity } from "./worktreeRoots.ts";

it("recognizes a folder after a restart renumbers its disk, but not one that replaced it", () => {
  expect(isSameFolderIdentity("16777229:42:1797476477846", "16777233:42:1797476477846")).toBe(true);
  expect(isSameFolderIdentity("1:42:1797476477846", "1:43:1797476477846")).toBe(false);
  expect(isSameFolderIdentity("1:42:1797476477846", "1:42:1797476477999")).toBe(false);
  // Without a birth time a reused inode would pass, so only an exact match does.
  expect(isSameFolderIdentity("1:42:", "2:42:")).toBe(false);
  expect(isSameFolderIdentity("1:42:0", "2:42:0")).toBe(false);
  expect(isSameFolderIdentity("1:42:", "1:42:")).toBe(true);
  expect(isSameFolderIdentity(undefined, null)).toBe(false);
});

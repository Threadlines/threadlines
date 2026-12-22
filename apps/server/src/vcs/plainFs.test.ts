// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";

import { expect, it } from "vite-plus/test";

import { pickPlainFs } from "./plainFs.ts";

it("uses the file calls Electron did not change, when there are any", () => {
  const promises = {};
  const asked: string[] = [];
  const host = (electron: string | undefined, found: unknown) =>
    ({
      versions: { electron },
      getBuiltinModule: (name: string) => (asked.push(name), found),
    }) as never;
  expect(pickPlainFs(host("45.0.0", { promises }))).toBe(promises);
  expect(asked).toEqual(["original-fs"]);
  expect(pickPlainFs(host("45.0.0", undefined))).toBe(NodeFs);
  expect(pickPlainFs(host(undefined, { promises }))).toBe(NodeFs);
});

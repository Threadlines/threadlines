// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const { showOpenDialog, showMessageBox } = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  showMessageBox: vi.fn(async (_options: { message: string; detail: string }) => ({ response: 0 })),
}));

vi.mock("electron", () => ({ dialog: { showOpenDialog, showMessageBox } }));

import * as ElectronDialog from "./ElectronDialog.ts";

describe("ElectronDialog", () => {
  it.effect("takes a folder that exists, and says so when a typed one doesn't", () =>
    Effect.gen(function* () {
      const dialog = yield* ElectronDialog.ElectronDialog;
      const pick = (path: string) => {
        showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path] });
        return dialog.pickFolder({ owner: Option.none(), defaultPath: Option.none() });
      };

      assert.deepEqual(yield* pick(NodeOS.tmpdir()), Option.some(NodeOS.tmpdir()));
      assert.equal(showMessageBox.mock.calls.length, 0);

      const missing = NodePath.join(NodeOS.tmpdir(), "threadlines-no-such-folder");
      assert.deepEqual(yield* pick(missing), Option.none());
      assert.deepInclude(showMessageBox.mock.lastCall?.[0], {
        message: "That folder doesn't exist",
        detail: `There is no folder at ${missing}. Check the spelling, or choose another folder.`,
      });
    }).pipe(Effect.provide(ElectronDialog.layer)),
  );
});

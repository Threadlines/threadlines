// @effect-diagnostics nodeBuiltinImport:off
import * as FsPromises from "node:fs/promises";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

const CONFIRM_BUTTON_INDEX = 1;

export interface ElectronDialogPickFolderInput {
  readonly owner: Option.Option<Electron.BrowserWindow>;
  readonly defaultPath: Option.Option<string>;
}

export interface ElectronDialogConfirmInput {
  readonly owner: Option.Option<Electron.BrowserWindow>;
  readonly message: string;
}

export interface ElectronDialogShape {
  readonly pickFolder: (
    input: ElectronDialogPickFolderInput,
  ) => Effect.Effect<Option.Option<string>>;
  readonly confirm: (input: ElectronDialogConfirmInput) => Effect.Effect<boolean>;
  /** Attached to `owner` as a sheet when given, rather than standing alone. */
  readonly showMessageBox: (
    options: Electron.MessageBoxOptions,
    owner?: Electron.BrowserWindow,
  ) => Effect.Effect<Electron.MessageBoxReturnValue>;
  readonly showErrorBox: (title: string, content: string) => Effect.Effect<void>;
}

export class ElectronDialog extends Context.Service<ElectronDialog, ElectronDialogShape>()(
  "threadlines/desktop/electron/Dialog",
) {}

/** Linux says "Open File" otherwise. macOS shows no title. */
const PICK_FOLDER_TITLE = "Choose a folder";

/** False only when nothing is there: a folder that can't be looked at still counts. */
async function folderExists(path: string): Promise<boolean> {
  try {
    return (await FsPromises.stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

const make = ElectronDialog.of({
  pickFolder: Effect.fn("desktop.electron.dialog.pickFolder")(function* (input) {
    const openDialogOptions: Electron.OpenDialogOptions = Option.match(input.defaultPath, {
      onNone: () => ({
        title: PICK_FOLDER_TITLE,
        properties: ["openDirectory", "createDirectory"],
      }),
      onSome: (defaultPath) => ({
        title: PICK_FOLDER_TITLE,
        properties: ["openDirectory", "createDirectory"],
        defaultPath,
      }),
    });
    const result = yield* Option.match(input.owner, {
      onNone: () => Effect.promise(() => Electron.dialog.showOpenDialog(openDialogOptions)),
      onSome: (owner) =>
        Effect.promise(() => Electron.dialog.showOpenDialog(owner, openDialogOptions)),
    });

    if (result.canceled) {
      return Option.none();
    }
    const folder = result.filePaths[0];
    if (folder === undefined) return Option.none();
    if (yield* Effect.promise(() => folderExists(folder))) return Option.some(folder);
    // Linux's dialog takes a typed path as it is, with no folder there.
    const missingFolderOptions: Electron.MessageBoxOptions = {
      type: "warning",
      buttons: ["OK"],
      noLink: true,
      message: "That folder doesn't exist",
      detail: `There is no folder at ${folder}. Check the spelling, or choose another folder.`,
    };
    yield* Option.match(input.owner, {
      onNone: () => Effect.promise(() => Electron.dialog.showMessageBox(missingFolderOptions)),
      onSome: (owner) =>
        Effect.promise(() => Electron.dialog.showMessageBox(owner, missingFolderOptions)),
    });
    return Option.none();
  }),
  confirm: Effect.fn("desktop.electron.dialog.confirm")(function* (input) {
    const normalizedMessage = input.message.trim();
    if (normalizedMessage.length === 0) {
      return false;
    }

    const options = {
      type: "question" as const,
      buttons: ["No", "Yes"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message: normalizedMessage,
    };
    const result = yield* Option.match(input.owner, {
      onNone: () => Effect.promise(() => Electron.dialog.showMessageBox(options)),
      onSome: (owner) => Effect.promise(() => Electron.dialog.showMessageBox(owner, options)),
    });
    return result.response === CONFIRM_BUTTON_INDEX;
  }),
  // Interrupting the fiber aborts the signal, which closes the box as if the
  // user had cancelled it, so a dialog never outlives the work that showed it.
  showMessageBox: (options, owner) =>
    Effect.promise((signal) =>
      owner === undefined || owner.isDestroyed()
        ? Electron.dialog.showMessageBox({ ...options, signal })
        : Electron.dialog.showMessageBox(owner, { ...options, signal }),
    ),
  showErrorBox: (title, content) =>
    Effect.sync(() => {
      Electron.dialog.showErrorBox(title, content);
    }),
});

export const layer = Layer.succeed(ElectronDialog, make);

/**
 * What was picked on the start screen during a first run. A picked folder is no
 * project until its thread starts, so only this record brings it back when the
 * app is closed before the first message.
 *
 * @module pickedFolders
 */
import type { EnvironmentId } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "../../hooks/useLocalStorage";

const PICKED_FOLDERS_STORAGE_KEY = "threadlines:first-run-picked-folders:v1";

const PickedFoldersSchema = Schema.Struct({
  environmentId: Schema.String,
  /** Folders opened from the computer, newest first. */
  paths: Schema.Array(Schema.String),
  /** The key of the project chosen last, which can be another one. */
  choice: Schema.String,
});

export function readPickedFolders(
  environmentId: EnvironmentId | null,
): typeof PickedFoldersSchema.Type | null {
  try {
    const saved = getLocalStorageItem(PICKED_FOLDERS_STORAGE_KEY, PickedFoldersSchema);
    return saved?.environmentId === environmentId ? saved : null;
  } catch {
    return null;
  }
}

export function savePickedFolders(picked: typeof PickedFoldersSchema.Type): void {
  try {
    setLocalStorageItem(PICKED_FOLDERS_STORAGE_KEY, picked, PickedFoldersSchema);
  } catch {
    // The folder is still picked for as long as the screen is open.
  }
}

export function forgetPickedFolders(): void {
  try {
    removeLocalStorageItem(PICKED_FOLDERS_STORAGE_KEY);
  } catch {
    // Read again only by another first run, which would list a folder it knows.
  }
}

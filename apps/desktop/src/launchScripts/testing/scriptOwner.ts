/** Stands in for the desktop app in tests that end it: `scriptOwner <list file> <command>`. */
import { fileURLToPath } from "node:url";

import { startScriptWatcher } from "../watcherClient.ts";

const [, , listFile = "", command = ""] = process.argv;

startScriptWatcher({
  executable: process.execPath,
  entryPath: fileURLToPath(new URL("../scriptWatcher.ts", import.meta.url)),
  listFile,
  cwd: process.cwd(),
  env: process.env,
  onReport: () => {},
  onLost: () => {},
}).send([{ id: "script", command }]);

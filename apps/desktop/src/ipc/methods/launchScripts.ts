import { DesktopLaunchScriptInputSchema, DesktopLaunchScriptSchema } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLaunchScripts from "../../launchScripts/DesktopLaunchScripts.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const LaunchScripts = Schema.Array(DesktopLaunchScriptSchema);

export const getLaunchScripts = makeIpcMethod({
  channel: IpcChannels.GET_LAUNCH_SCRIPTS_CHANNEL,
  payload: Schema.Void,
  result: LaunchScripts,
  handler: Effect.fn("desktop.ipc.launchScripts.get")(function* () {
    const launchScripts = yield* DesktopLaunchScripts.DesktopLaunchScripts;
    return yield* launchScripts.list;
  }),
});

export const saveLaunchScript = makeIpcMethod({
  channel: IpcChannels.SAVE_LAUNCH_SCRIPT_CHANNEL,
  payload: DesktopLaunchScriptInputSchema,
  result: LaunchScripts,
  handler: Effect.fn("desktop.ipc.launchScripts.save")(function* (input) {
    const launchScripts = yield* DesktopLaunchScripts.DesktopLaunchScripts;
    return yield* launchScripts.save(input);
  }),
});

export const removeLaunchScript = makeIpcMethod({
  channel: IpcChannels.REMOVE_LAUNCH_SCRIPT_CHANNEL,
  payload: Schema.String,
  result: LaunchScripts,
  handler: Effect.fn("desktop.ipc.launchScripts.remove")(function* (id) {
    const launchScripts = yield* DesktopLaunchScripts.DesktopLaunchScripts;
    return yield* launchScripts.remove(id);
  }),
});

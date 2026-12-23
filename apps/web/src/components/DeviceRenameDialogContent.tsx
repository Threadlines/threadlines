/** The body of a computer's or a device's rename dialog (DeviceRenameDialog.tsx). */
import {
  DEVICE_NAME_MAX_LENGTH,
  type ExecutionEnvironmentPlatformOs,
} from "@threadlines/contracts";

import { readEnvironmentApi } from "../environmentApi";
import { renameServerClientSession } from "../environments/primary";
import { closeDeviceRenameDialog, type DeviceRenameRequest } from "./DeviceRenameDialog";
import { RenameDialogForm } from "./RenameDialogForm";

const SYSTEM_NAMES: Record<ExecutionEnvironmentPlatformOs, string> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
  unknown: "its system",
};

export function DeviceRenameDialogContent({ request }: { readonly request: DeviceRenameRequest }) {
  return request.kind === "computer" ? (
    <ComputerRenameContent request={request} />
  ) : (
    <DeviceRenameContent request={request} />
  );
}

function ComputerRenameContent({
  request,
}: {
  readonly request: Extract<DeviceRenameRequest, { kind: "computer" }>;
}) {
  return (
    <RenameDialogForm
      title={`Rename ${request.label}`}
      description="Your phones and other computers see it by this name."
      inputLabel="Computer name"
      initialValue={request.label}
      placeholder={request.systemLabel}
      hint={`Leave it empty to use ${request.systemLabel}, the name ${SYSTEM_NAMES[request.os]} gives it.`}
      allowEmpty
      maxLength={DEVICE_NAME_MAX_LENGTH}
      failure="The computer couldn't be renamed."
      testId="computer-rename"
      onClose={() => closeDeviceRenameDialog()}
      onSave={async (name) => {
        const api = readEnvironmentApi(request.environmentId);
        if (!api) throw new Error(`${request.label} isn't connected.`);
        await api.settings.update({
          computerName: name.length === 0 || name === request.systemLabel ? null : name,
        });
        closeDeviceRenameDialog(request.id);
      }}
    />
  );
}

function DeviceRenameContent({
  request,
}: {
  readonly request: Extract<DeviceRenameRequest, { kind: "device" }>;
}) {
  return (
    <RenameDialogForm
      title={`Rename ${request.shownAs}`}
      description="This computer shows it by this name, and its agents see it on messages it sends."
      inputLabel="Device name"
      initialValue={request.label}
      placeholder={request.deviceLabel}
      hint={`Leave it empty to use ${request.deviceLabel}.`}
      allowEmpty
      maxLength={DEVICE_NAME_MAX_LENGTH}
      failure="The device couldn't be renamed."
      testId="device-rename"
      onClose={() => closeDeviceRenameDialog()}
      onSave={async (name) => {
        await renameServerClientSession(
          request.sessionId,
          name.length === 0 || name === request.deviceLabel ? null : name,
        );
        closeDeviceRenameDialog(request.id);
      }}
    />
  );
}

import type { ExecutionEnvironmentDescriptor } from "@threadlines/contracts";

// Use the computer running Chrome, which can differ from the device showing the chat.
export function controlPlatform(descriptor: ExecutionEnvironmentDescriptor | null | undefined) {
  if (descriptor?.capabilities.computerControl !== true) return null;
  const { os } = descriptor.platform;
  return os === "darwin" || os === "windows" ? os : null;
}

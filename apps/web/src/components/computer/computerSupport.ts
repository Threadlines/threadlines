import type { ExecutionEnvironmentDescriptor } from "@threadlines/contracts";

export function computerSupport(
  descriptor: ExecutionEnvironmentDescriptor | null | undefined,
): "mac" | "windows" | null {
  if (!descriptor?.capabilities.computerControl) return null;
  if (descriptor.platform.os === "darwin") return "mac";
  if (descriptor.platform.os === "windows" && descriptor.capabilities.windowsBrowserControl) {
    return "windows";
  }
  return null;
}

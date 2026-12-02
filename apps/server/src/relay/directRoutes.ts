import { networkInterfaces } from "node:os";

import { formatHostForUrl, isLoopbackHost, isWildcardHost } from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof networkInterfaces>;

/**
 * Container and VM plumbing adapters whose subnets are only reachable on this
 * host. Mesh VPN adapters such as Tailscale (`utun*`) and host-bridged LAN
 * adapters (macOS `bridge0`, Hyper-V external switches) are kept.
 */
const CONTAINER_OR_VM_INTERFACE_PATTERN =
  /^(?:docker\d*|br-[0-9a-f]+|veth(?!ernet)|vmnet|vboxnet|virbr|podman|cni|flannel|kube)|vethernet\s*\((?:wsl|default\s+switch)|\bwsl\b|vmware|virtualbox|\bvbox\b/i;

/** Resolves the explicit or scheme-default TCP port from an HTTP(S) origin. */
export function resolveOriginPort(origin: string): number | null {
  try {
    const url = new URL(origin);
    if (url.port.length > 0) {
      const explicit = Number(url.port);
      return Number.isInteger(explicit) && explicit > 0 ? explicit : null;
    }
    if (url.protocol === "http:" || url.protocol === "ws:") return 80;
    if (url.protocol === "https:" || url.protocol === "wss:") return 443;
    return null;
  } catch {
    return null;
  }
}

/** The direct-connection endpoint a device dials, under this server's address. */
export function directRoutePath(deviceId: string): string {
  return `/relay/direct/${encodeURIComponent(deviceId)}`;
}

/**
 * The origins (`ws://address:port`, Tailscale `wss://name`) this server can
 * be reached at without the relay: every external IPv4 address when the
 * server listens on all interfaces (Same network on), the explicit address it
 * was started on, and the Tailscale HTTPS name when Tailscale Serve is on. A
 * loopback-only server offers just Tailscale.
 */
export function computeDirectOrigins(input: {
  readonly bindHost: string | undefined;
  readonly port: number;
  readonly tailscaleHttpsBaseUrl: string | null;
  readonly interfaces?: NetworkInterfacesMap;
}): ReadonlyArray<string> {
  const origins: Array<string> = [];
  if (input.bindHost === undefined || isWildcardHost(input.bindHost)) {
    const interfaces = input.interfaces ?? networkInterfaces();
    for (const [name, entries] of Object.entries(interfaces)) {
      if (CONTAINER_OR_VM_INTERFACE_PATTERN.test(name)) continue;
      for (const entry of entries ?? []) {
        // Older Node versions report the family as a number.
        const family = String(entry.family);
        if (entry.internal || (family !== "IPv4" && family !== "4")) continue;
        if (entry.address.startsWith("169.254.")) continue;
        origins.push(`ws://${entry.address}:${input.port}`);
      }
    }
  } else if (!isLoopbackHost(input.bindHost)) {
    origins.push(`ws://${formatHostForUrl(input.bindHost)}:${input.port}`);
  }
  if (input.tailscaleHttpsBaseUrl) {
    const url = new URL(input.tailscaleHttpsBaseUrl);
    url.protocol = "wss:";
    origins.push(url.origin);
  }
  return [...new Set(origins)];
}

/** A device's direct route at one of the origins above. */
export function directRouteAt(origin: string, deviceId: string): string {
  const url = new URL(origin);
  url.pathname = directRoutePath(deviceId);
  return url.toString();
}

/**
 * Where a "Connect a device" device can reach this server without the relay
 * (see computeDirectOrigins). Routes are hints: the end-to-end handshake
 * decides whether the far end is really this computer.
 */
export function computeDirectRoutes(input: {
  readonly bindHost: string | undefined;
  readonly port: number;
  readonly deviceId: string;
  readonly tailscaleHttpsBaseUrl: string | null;
  readonly interfaces?: NetworkInterfacesMap;
}): ReadonlyArray<string> {
  return computeDirectOrigins(input).map((origin) => directRouteAt(origin, input.deviceId));
}

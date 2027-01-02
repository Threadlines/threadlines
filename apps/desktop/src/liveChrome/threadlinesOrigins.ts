/**
 * The addresses Threadlines itself is served from: the local server, its
 * Tailscale and LAN addresses, and the dev server.
 *
 * The server advertises one LAN address but answers on all of them, so every
 * address and name this computer has counts.
 *
 * Both things that reach into the user's Chrome must keep away from them: an
 * agent that could open Threadlines there could answer its own approvals.
 */
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import { buildExcludedThreadlinesOrigins } from "./urlSanitizer.ts";

const ADVERTISED_ORIGINS_CACHE_TTL_MS = 15_000;

export interface ThreadlinesOrigins {
  /** The ones known from configuration alone. */
  readonly fixed: ReadonlySet<string>;
  /** Those, and the ones the running server answers on right now. */
  readonly resolve: () => Promise<ReadonlySet<string>>;
}

function ownHosts(
  interfaces: DesktopServerExposure.DesktopNetworkInterfaces,
): ReadonlyArray<string> {
  // The server listens on IPv4. Bonjour serves the same name under `.local`.
  const addresses = Object.values(interfaces).flatMap((entries) =>
    (entries ?? []).filter((entry) => entry.family === "IPv4").map((entry) => entry.address),
  );
  const name = NodeOS.hostname().replace(/\.local$/iu, "");
  return name === "" ? addresses : [...addresses, name, `${name}.local`];
}

export const makeThreadlinesOrigins = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const serverExposure = yield* Effect.serviceOption(DesktopServerExposure.DesktopServerExposure);
  const readInterfaces = Option.match(
    yield* Effect.serviceOption(DesktopServerExposure.DesktopNetworkInterfacesService),
    { onNone: () => Effect.succeed({}), onSome: (interfaces) => interfaces.read },
  );

  const staticExtraOrigins: string[] = [...config.desktopHttpsEndpointUrls];
  if (Option.isSome(config.devServerUrl)) {
    staticExtraOrigins.push(config.devServerUrl.value.origin);
  }
  const staticPorts: number[] = [];
  if (Option.isSome(config.configuredBackendPort)) {
    staticPorts.push(config.configuredBackendPort.value);
  }
  const fixed = buildExcludedThreadlinesOrigins({
    localServerPorts: staticPorts,
    extraOrigins: staticExtraOrigins,
  });

  let cachedAdvertisedOrigins: string[] = [];
  let cachedAdvertisedExpiresAt = 0;

  const resolve = async (): Promise<ReadonlySet<string>> => {
    if (Option.isNone(serverExposure)) {
      return fixed;
    }
    const localPorts: number[] = [...staticPorts];
    const extraOrigins: string[] = [...staticExtraOrigins];
    try {
      const [backendCfg, exposureState] = await Promise.all([
        Effect.runPromise(serverExposure.value.backendConfig),
        Effect.runPromise(serverExposure.value.getState),
      ]);
      if (backendCfg.port > 0) {
        localPorts.push(backendCfg.port);
        for (const host of ownHosts(await Effect.runPromise(readInterfaces))) {
          extraOrigins.push(`http://${host}:${backendCfg.port}`);
        }
      }
      if (backendCfg.tailscaleServeEnabled && backendCfg.tailscaleServePort > 0) {
        localPorts.push(backendCfg.tailscaleServePort);
      }
      if (exposureState.endpointUrl) {
        extraOrigins.push(exposureState.endpointUrl);
      }
      const now = Date.now();
      if (now >= cachedAdvertisedExpiresAt) {
        cachedAdvertisedExpiresAt = now + ADVERTISED_ORIGINS_CACHE_TTL_MS;
        const endpoints = await Effect.runPromise(
          serverExposure.value.getAdvertisedEndpoints.pipe(Effect.orElseSucceed(() => [])),
        );
        cachedAdvertisedOrigins = endpoints
          .map((ep) => ep.httpBaseUrl)
          .filter((u): u is string => typeof u === "string" && u.length > 0);
      }
      extraOrigins.push(...cachedAdvertisedOrigins);
    } catch {
      // Keep static excluded origins on transient lookup failure.
    }
    return buildExcludedThreadlinesOrigins({ localServerPorts: localPorts, extraOrigins });
  };

  return { fixed, resolve } satisfies ThreadlinesOrigins;
});

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import { makeThreadlinesOrigins } from "./threadlinesOrigins.ts";

const address = (ip: string, family: "IPv4" | "IPv6" = "IPv4") => ({
  address: ip,
  family,
  internal: false,
});

describe("makeThreadlinesOrigins", () => {
  it.effect("counts every address of a computer on two networks, not just the advertised one", () =>
    Effect.gen(function* () {
      const origins = yield* makeThreadlinesOrigins;
      const found = yield* Effect.promise(() => origins.resolve());
      for (const host of ["127.0.0.1", "192.168.1.20", "10.0.0.7"]) {
        expect(found).toContain(`http://${host}:3773`);
      }
      expect(found).not.toContain("http://192.168.1.20:5173");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopConfig.layerTest({}),
          Layer.succeed(DesktopServerExposure.DesktopNetworkInterfacesService, {
            read: Effect.succeed({
              en0: [address("192.168.1.20"), address("fe80::1", "IPv6")],
              en5: [address("10.0.0.7")],
            }),
          }),
          Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
            backendConfig: Effect.succeed({ port: 3773, tailscaleServeEnabled: false }),
            getState: Effect.succeed({ endpointUrl: "http://192.168.1.20:3773" }),
            getAdvertisedEndpoints: Effect.succeed([]),
          } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]),
        ),
      ),
    ),
  );
});

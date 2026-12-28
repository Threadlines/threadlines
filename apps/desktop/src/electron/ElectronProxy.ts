import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

export interface ElectronProxyShape {
  /** The rule the system's settings give for an address, as Chromium writes it ("PROXY host:80; DIRECT"). */
  readonly resolve: (url: string) => Effect.Effect<Option.Option<string>>;
}

export class ElectronProxy extends Context.Service<ElectronProxy, ElectronProxyShape>()(
  "threadlines/desktop/electron/Proxy",
) {}

/** The first proxy in the rule as a URL. None for a direct connection, or SOCKS, which Node can't use. */
export function proxyUrlFromRule(rule: string): string | undefined {
  const [, kind, host] = /^\s*(PROXY|HTTPS)\s+([^\s;]+)/i.exec(rule) ?? [];
  if (kind === undefined || host === undefined) return undefined;
  return `${kind.toUpperCase() === "HTTPS" ? "https" : "http"}://${host}`;
}

const make = ElectronProxy.of({
  resolve: (url) =>
    Effect.tryPromise(() => Electron.session.defaultSession.resolveProxy(url)).pipe(
      // An automatic setup script can take its time; the server shouldn't wait for it.
      Effect.timeout("3 seconds"),
      Effect.option,
    ),
});

export const layer = Layer.succeed(ElectronProxy, make);

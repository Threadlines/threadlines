/** Where Node keeps the dispatcher its built-in `fetch` sends requests through. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.2");

/**
 * Keeps Node's built-in `fetch` on HTTP/1.1, as it is before Node 26.
 *
 * Node 26 uses HTTP/2 where a site offers it. There, a request cancelled at the
 * wrong moment stays attached to its connection, and closing the connection four
 * idle seconds later raises an error on it that nothing can catch, which ends
 * the server (https://github.com/nodejs/undici/issues/6143). The server cancels
 * requests all the time, for one when a browser that asked for something leaves.
 */
export function keepFetchOnHttp1(): void {
  if (Number.parseInt(process.versions.node, 10) < 26) return;
  // Node loads fetch, and sets its dispatcher, when something first reads it.
  Reflect.get(globalThis, "Headers");
  const dispatcher: object | undefined = Reflect.get(globalThis, GLOBAL_DISPATCHER);
  if (dispatcher === undefined) return;
  // The same kind as Node picked: with NODE_USE_ENV_PROXY it is the one that
  // goes through the user's proxy.
  const Dispatcher = dispatcher.constructor as new (options: { allowH2: boolean }) => object;
  Reflect.set(globalThis, GLOBAL_DISPATCHER, new Dispatcher({ allowH2: false }));
}

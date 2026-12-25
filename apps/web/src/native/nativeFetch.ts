/**
 * The relay takes a join (POST /v2/join) only from the hosted app's origins
 * or from no browser at all (apps/relay-worker/src/v2/routing.ts). The app's
 * page is http://localhost, so that one request goes through Android's own
 * HTTP stack, which sends no Origin. Everything after it (the encrypted
 * socket, the handshake) is unchanged and still end-to-end encrypted.
 */
import { CapacitorHttp } from "@capacitor/core";

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function isRelayJoin(url: string, method: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  try {
    return new URL(url, window.location.href).pathname === "/v2/join";
  } catch {
    return false;
  }
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

export function installNativeRelayJoinFetch() {
  const browserFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (!isRelayJoin(url, method)) return browserFetch(input, init);

    const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
    if (body !== undefined && body !== null && typeof body !== "string") {
      // Joins always send JSON text; anything else keeps the browser's path.
      return browserFetch(input, init);
    }
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const headers = headersToRecord(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const native = await CapacitorHttp.request({
      url: new URL(url, window.location.href).toString(),
      method: "POST",
      headers,
      data: body ?? undefined,
      responseType: "text",
      connectTimeout: 20_000,
      readTimeout: 20_000,
    });
    const text = typeof native.data === "string" ? native.data : JSON.stringify(native.data);
    return new Response(native.status === 204 ? null : text, {
      status: native.status,
      headers: native.headers,
    });
  };
}

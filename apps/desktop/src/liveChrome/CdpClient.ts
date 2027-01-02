/**
 * Minimal loopback RFC 6455 WebSocket client for Chrome DevTools Protocol (CDP).
 *
 * Designed specifically for Chrome 144+'s built-in remote debugging (`DevToolsActivePort`):
 * - Connects strictly to `127.0.0.1` loopback addresses.
 * - Supports RFC 6455 fragmented frames (`fin = 0` + `0x0` continuation) and 64-bit
 *   payload lengths so multi-megabyte screenshots parse cleanly.
 * - Supports long upgrade wait (default 60s, cancellable via AbortSignal) while Chrome
 *   displays its native "Allow remote debugging?" confirmation prompt.
 * - Handles half-open TCP FIN (`socket.on("end")`) so mid-action disconnects immediately
 *   reject pending CDP calls (letting callers return `OUTCOME_UNKNOWN` with zero replay).
 */
import crypto from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";

export interface CdpEventMessage {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string | undefined;
}

export class CdpError extends Error {
  readonly code: string;
  readonly cdpCode?: number | undefined;

  constructor(code: string, message: string, cdpCode?: number) {
    super(message);
    this.name = "CdpError";
    this.code = code;
    this.cdpCode = cdpCode;
  }
}

interface PendingCommand {
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_CLIENT_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_FRAME_BYTES = 125;

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const payloadLength = payload.byteLength;
  if (payloadLength > MAX_CLIENT_FRAME_BYTES) {
    throw new CdpError(
      "CDP_PAYLOAD_TOO_LARGE",
      `CDP client frame exceeds maximum size (${MAX_CLIENT_FRAME_BYTES} bytes).`,
    );
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.byteLength; i += 1) {
    masked[i] = (masked[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  const firstByte = 0x80 | (opcode & 0x0f);
  let header: Buffer;
  if (payloadLength < 126) {
    header = Buffer.from([firstByte, 0x80 | payloadLength]);
  } else if (payloadLength < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payloadLength, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payloadLength), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

export class CdpClient {
  private readonly socket: Duplex;
  private closed = false;
  private nextId = 1;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragmentedChunks: Buffer[] = [];

  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventListeners = new Set<(event: CdpEventMessage) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();

  private constructor(socket: Duplex, initialHead: Buffer) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("end", () => this.handleDisconnect("CDP_SOCKET_ENDED"));
    socket.on("close", () => this.handleDisconnect("CDP_SOCKET_CLOSED"));
    socket.on("error", (err: Error) => this.handleDisconnect(`CDP_SOCKET_ERROR:${err.message}`));
    if (initialHead.byteLength > 0) {
      this.onData(initialHead);
    }
    socket.resume();
  }

  static connect(
    wsUrl: string,
    options: {
      readonly browserLabel?: string;
      readonly connectTimeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<CdpClient> {
    let parsed: URL;
    try {
      parsed = new URL(wsUrl);
    } catch {
      return Promise.reject(new CdpError("INVALID_CDP_URL", `Invalid CDP WebSocket URL: ${wsUrl}`));
    }
    if (
      parsed.protocol !== "ws:" ||
      (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")
    ) {
      return Promise.reject(
        new CdpError("NON_LOOPBACK_CDP_URL", "CDP client connects strictly to 127.0.0.1 loopback."),
      );
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return Promise.reject(
        new CdpError("INVALID_CDP_URL", "CDP WebSocket URL is missing a valid port."),
      );
    }

    const browser = options.browserLabel ?? "Chrome";
    const timeoutMs = options.connectTimeoutMs ?? 60_000;
    return new Promise<CdpClient>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new CdpError("CONNECT_CANCELLED", `${browser} connection was cancelled.`));
        return;
      }

      let settled = false;
      const key = crypto.randomBytes(16).toString("base64");
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
      });

      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        req.destroy();
        reject(err);
      };

      const onAbort = () => {
        fail(new CdpError("CONNECT_CANCELLED", `${browser} connection was cancelled.`));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        fail(
          new CdpError(
            "CHROME_CONSENT_TIMEOUT",
            `Timed out waiting for ${browser} to allow remote debugging. Check the prompt in ${browser} and try again.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      const expectedAccept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");

      req.once("upgrade", (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        const acceptHeader = res.headers["sec-websocket-accept"];
        if (typeof acceptHeader !== "string" || acceptHeader.trim() !== expectedAccept) {
          socket.destroy();
          fail(
            new CdpError(
              "CDP_INVALID_HANDSHAKE",
              "Target port failed RFC 6455 WebSocket handshake verification (DevToolsActivePort may be stale).",
            ),
          );
          return;
        }
        settled = true;
        cleanup();
        resolve(new CdpClient(socket, head));
      });

      req.once("response", (res) => {
        res.resume();
        const code = res.statusCode ?? 0;
        fail(
          new CdpError(
            code === 403 ? "CHROME_CONSENT_DENIED" : "CDP_UPGRADE_REJECTED",
            code === 403
              ? `${browser} declined the remote debugging connection. Check whether remote debugging is on.`
              : `${browser} rejected WebSocket upgrade with HTTP ${code}.`,
          ),
        );
      });

      req.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ECONNREFUSED") {
          fail(
            new CdpError(
              "CHROME_NOT_LISTENING",
              `${browser} is not listening on its debugging port. Check that ${browser} is open and remote debugging is on.`,
            ),
          );
          return;
        }
        fail(
          new CdpError("CDP_CONNECT_FAILED", `Could not connect to ${browser} CDP: ${err.message}`),
        );
      });

      req.end();
    });
  }

  isOpen(): boolean {
    return !this.closed;
  }

  onEvent(listener: (event: CdpEventMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CdpError("CDP_DISCONNECTED", "Chrome CDP connection is closed."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new CdpError(
            "CDP_TIMEOUT",
            `Chrome CDP command '${method}' timed out after ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) payload.params = params;
      if (sessionId !== undefined) payload.sessionId = sessionId;

      try {
        this.socket.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(payload), "utf8")));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new CdpError(
            "CDP_DISCONNECTED",
            `Failed writing CDP command '${method}': ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  close(reason = "CLIENT_CLOSED"): void {
    if (this.closed) return;
    try {
      this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
    } catch {
      // Ignore write error during teardown.
    }
    this.handleDisconnect(reason);
  }

  private handleDisconnect(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new CdpError(
          "CDP_DISCONNECTED",
          `Chrome disconnected during '${entry.method}' (${reason}).`,
        ),
      );
    }
    for (const listener of this.closeListeners) {
      listener(reason);
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.byteLength >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      if (b0 === undefined || b1 === undefined) return;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.byteLength < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          this.handleDisconnect("CDP_FRAME_TOO_LARGE");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buffer.byteLength < offset + maskLen + payloadLen) return;
      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(
        this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen),
      );
      // An empty slice would still hold the whole message it was cut from, and a
      // reply can list every cookie in a profile.
      const rest = this.buffer.subarray(offset + maskLen + payloadLen);
      this.buffer = rest.byteLength === 0 ? Buffer.alloc(0) : rest;
      if (maskKey !== null) {
        for (let i = 0; i < payload.byteLength; i += 1) {
          payload[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
      }

      // Control frames (close, ping, pong) may appear between fragmented data frames
      // and per RFC 6455 section 5.5 must have a payload length of 125 bytes or less.
      if ((opcode & 0x08) !== 0 && payload.byteLength > MAX_CONTROL_FRAME_BYTES) {
        this.handleDisconnect("CDP_CONTROL_FRAME_TOO_LARGE");
        return;
      }
      if (opcode === 0x8) {
        this.handleDisconnect("CDP_PEER_CLOSED");
        return;
      }
      if (opcode === 0x9) {
        if (!this.closed) {
          this.socket.write(encodeClientFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) {
            this.handleTextMessage(payload.toString("utf8"));
          }
        } else {
          this.fragmentedOpcode = opcode;
          this.fragmentedChunks = [payload];
        }
      } else if (opcode === 0x0 && this.fragmentedOpcode !== null) {
        this.fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragmentedChunks);
          const origOpcode = this.fragmentedOpcode;
          this.fragmentedOpcode = null;
          this.fragmentedChunks = [];
          if (origOpcode === 0x1) {
            this.handleTextMessage(full.toString("utf8"));
          }
        }
      }
    }
  }

  private handleTextMessage(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (typeof msg.error === "object" && msg.error !== null) {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new CdpError(
            "CDP_COMMAND_ERROR",
            errObj.message ?? `CDP command '${pending.method}' failed.`,
            errObj.code,
          ),
        );
      } else {
        pending.resolve((msg.result as Record<string, unknown> | undefined) ?? {});
      }
      return;
    }

    if (typeof msg.method === "string") {
      const event: CdpEventMessage = {
        method: msg.method,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
        sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
      };
      for (const listener of this.eventListeners) {
        listener(event);
      }
    }
  }
}

import { RELAY_TOKEN_PROTOCOL_PREFIX, RELAY_WEBSOCKET_PROTOCOL } from "@threadlines/contracts";

const OPEN_TIMEOUT_MS = 10_000;
const MAX_BUFFERED_OPEN_MESSAGES = 256;

interface BufferedSocketState {
  readonly messages: Array<unknown>;
  closed: boolean;
  attached: boolean;
  readonly onMessage: (event: MessageEvent) => void;
  readonly onClose: () => void;
  readonly onError: () => void;
}

const bufferedSockets = new WeakMap<WebSocket, BufferedSocketState>();

function detachBuffer(socket: WebSocket, state: BufferedSocketState): void {
  if (state.attached) return;
  state.attached = true;
  bufferedSockets.delete(socket);
  socket.removeEventListener("message", state.onMessage);
  socket.removeEventListener("close", state.onClose);
  socket.removeEventListener("error", state.onError);
}

function waitForOpenAndBuffer(socket: WebSocket, label: string): Promise<void> {
  const state: BufferedSocketState = {
    messages: [],
    closed: false,
    attached: false,
    onMessage: (event: MessageEvent) => {
      if (state.attached) return;
      if (state.messages.length >= MAX_BUFFERED_OPEN_MESSAGES) {
        state.closed = true;
        closeQuietly(socket, "Too many messages before pipe attached.");
        return;
      }
      state.messages.push(event.data);
    },
    onClose: () => {
      if (state.attached) return;
      state.closed = true;
    },
    onError: () => {
      if (state.attached) return;
      state.closed = true;
    },
  };
  bufferedSockets.set(socket, state);
  socket.addEventListener("message", state.onMessage);

  if (socket.readyState === WebSocket.OPEN) {
    socket.addEventListener("close", state.onClose);
    socket.addEventListener("error", state.onError);
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanupOpen();
      detachBuffer(socket, state);
      reject(new Error(`${label} socket did not open in time.`));
    }, OPEN_TIMEOUT_MS);
    const cleanupOpen = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanupOpen();
      socket.addEventListener("close", state.onClose);
      socket.addEventListener("error", state.onError);
      resolve();
    };
    const onError = () => {
      cleanupOpen();
      detachBuffer(socket, state);
      reject(new Error(`${label} socket failed to open.`));
    };
    const onClose = (event: CloseEvent) => {
      cleanupOpen();
      detachBuffer(socket, state);
      reject(new Error(`${label} socket closed before opening (${event.code}).`));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

/**
 * Attaches live message/close listeners to a socket opened via
 * {@link openRelayPipeSocket} or {@link openLoopbackSocket}, draining any
 * frames or close events that arrived between `open` and attach. Also works on
 * plain sockets (such as mocks in tests).
 */
export function attachBufferedSocket(
  socket: WebSocket,
  handlers: {
    readonly onMessage: (data: unknown) => void;
    readonly onClose: () => void;
  },
): void {
  const state = bufferedSockets.get(socket);
  if (state) {
    detachBuffer(socket, state);
  }
  const bufferedMessages = state?.messages ?? [];
  const wasClosed =
    state?.closed === true ||
    socket.readyState === WebSocket.CLOSING ||
    socket.readyState === WebSocket.CLOSED;
  let closed = false;
  const emitClose = () => {
    if (closed) return;
    closed = true;
    handlers.onClose();
  };
  socket.addEventListener("message", (event: MessageEvent) => {
    if (!closed) handlers.onMessage(event.data);
  });
  socket.addEventListener("close", emitClose);
  socket.addEventListener("error", emitClose);
  for (const data of bufferedMessages) {
    if (closed) break;
    handlers.onMessage(data);
  }
  if (wasClosed) {
    emitClose();
  }
}

/** Releases early-message buffering when a newly opened socket is closed unused. */
export function discardBufferedSocket(socket: WebSocket): void {
  const state = bufferedSockets.get(socket);
  if (state) {
    detachBuffer(socket, state);
  }
}

function closeQuietly(socket: WebSocket, reason: string): void {
  discardBufferedSocket(socket);
  if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
  try {
    socket.close(1000, reason.slice(0, 120));
  } catch {
    // Already closing.
  }
}

/** The host end of a device's relay pipe, binary frames as ArrayBuffers. */
export async function openRelayPipeSocket(input: {
  readonly relayPipeUrl: string;
  readonly hostSecret: string;
}): Promise<WebSocket> {
  const socket = new WebSocket(input.relayPipeUrl, [
    RELAY_WEBSOCKET_PROTOCOL,
    `${RELAY_TOKEN_PROTOCOL_PREFIX}${input.hostSecret}`,
  ]);
  socket.binaryType = "arraybuffer";
  try {
    await waitForOpenAndBuffer(socket, "Relay pipe");
  } catch (error) {
    closeQuietly(socket, "Relay pipe failed.");
    throw error;
  }
  return socket;
}

/** This server's own `/ws`, signed in as a device's session. */
export async function openLoopbackSocket(localSocketUrl: string): Promise<WebSocket> {
  const socket = new WebSocket(localSocketUrl);
  try {
    await waitForOpenAndBuffer(socket, "Local server");
  } catch (error) {
    closeQuietly(socket, "Connection aborted.");
    throw error;
  }
  return socket;
}

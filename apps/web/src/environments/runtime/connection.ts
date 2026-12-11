import type {
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamEvent,
  ServerConfigStreamEvent,
  ServerLifecycleWelcomePayload,
  TerminalStreamEvent,
} from "@threadlines/contracts";
import type { KnownEnvironment } from "@threadlines/client-runtime";

import type { WsRpcClient } from "~/rpc/wsRpcClient";
import { connectTerminalStreams, noteTerminalServerCapabilities } from "~/terminalStreams";

export interface EnvironmentConnection {
  readonly kind: "primary" | "saved";
  readonly environmentId: EnvironmentId;
  readonly knownEnvironment: KnownEnvironment;
  readonly client: WsRpcClient;
  readonly ensureBootstrapped: () => Promise<void>;
  readonly reconnect: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface OrchestrationHandlers {
  readonly applyShellEvent: (
    event: OrchestrationShellStreamEvent,
    environmentId: EnvironmentId,
  ) => void;
  readonly syncShellSnapshot: (
    snapshot: OrchestrationShellSnapshot,
    environmentId: EnvironmentId,
  ) => void;
  readonly applyTerminalEvent: (event: TerminalStreamEvent, environmentId: EnvironmentId) => void;
}

interface EnvironmentConnectionInput extends OrchestrationHandlers {
  readonly kind: "primary" | "saved";
  readonly knownEnvironment: KnownEnvironment;
  readonly client: WsRpcClient;
  readonly refreshMetadata?: () => Promise<void>;
  /** What the server said about itself before connecting, when known. */
  readonly descriptor?: ExecutionEnvironmentDescriptor | null;
  /**
   * Receives every server config event, not just the opening snapshot: live
   * provider status, keybinding, and settings updates keep the environment's
   * config current instead of freezing it at connect time.
   */
  readonly onConfigEvent?: (event: ServerConfigStreamEvent) => void;
  readonly onWelcome?: (payload: ServerLifecycleWelcomePayload) => void;
}

function createBootstrapGate() {
  let resolve: (() => void) | null = null;
  let reject: ((error: unknown) => void) | null = null;
  const allocate = () => {
    const next = new Promise<void>((nextResolve, nextReject) => {
      resolve = nextResolve;
      reject = nextReject;
    });
    // Rejecting before any caller awaits `wait()` (for example when reconnect
    // fails before waiting) must not emit an unhandled rejection; callers who
    // later await `wait()` still receive the rejection.
    void next.catch(() => undefined);
    return next;
  };
  let promise = allocate();

  return {
    wait: () => promise,
    resolve: () => {
      resolve?.();
      resolve = null;
      reject = null;
    },
    reject: (error: unknown) => {
      reject?.(error);
      resolve = null;
      reject = null;
    },
    reset: () => {
      // Keep the existing unsettled promise when a reset arrives while waiters
      // are already waiting on it (e.g. `onResubscribe` firing during
      // `connection.reconnect()`), so callers are never orphaned.
      if (resolve !== null) {
        return;
      }
      promise = allocate();
    },
  };
}

export function createEnvironmentConnection(
  input: EnvironmentConnectionInput,
): EnvironmentConnection {
  const environmentId = input.knownEnvironment.environmentId;

  if (!environmentId) {
    throw new Error(
      `Known environment ${input.knownEnvironment.label} is missing its environmentId.`,
    );
  }

  let disposed = false;
  const bootstrapGate = createBootstrapGate();
  const shouldObserveLifecycle = input.kind === "saved" || input.onWelcome !== undefined;
  const shouldObserveConfig = input.kind === "saved" || input.onConfigEvent !== undefined;

  const observeEnvironmentIdentity = (nextEnvironmentId: EnvironmentId, source: string) => {
    if (environmentId !== nextEnvironmentId) {
      throw new Error(
        `Environment connection ${environmentId} changed identity to ${nextEnvironmentId} via ${source}.`,
      );
    }
  };

  const unsubLifecycle = shouldObserveLifecycle
    ? input.client.server.subscribeLifecycle(
        (event: Parameters<Parameters<WsRpcClient["server"]["subscribeLifecycle"]>[0]>[0]) => {
          if (event.type !== "welcome") {
            return;
          }
          observeEnvironmentIdentity(
            event.payload.environment.environmentId,
            "server lifecycle welcome",
          );
          noteTerminalServerCapabilities(environmentId, event.payload.environment.capabilities);
          input.onWelcome?.(event.payload);
        },
      )
    : () => undefined;

  const unsubConfig = shouldObserveConfig
    ? input.client.server.subscribeConfig(
        (event: Parameters<Parameters<WsRpcClient["server"]["subscribeConfig"]>[0]>[0]) => {
          if (event.type === "snapshot") {
            observeEnvironmentIdentity(
              event.config.environment.environmentId,
              "server config snapshot",
            );
            noteTerminalServerCapabilities(environmentId, event.config.environment.capabilities);
          }
          input.onConfigEvent?.(event);
        },
      )
    : () => undefined;

  const unsubShell = input.client.orchestration.subscribeShell(
    (item: Parameters<Parameters<WsRpcClient["orchestration"]["subscribeShell"]>[0]>[0]) => {
      if (item.kind === "snapshot") {
        input.syncShellSnapshot(item.snapshot, environmentId);
        bootstrapGate.resolve();
        return;
      }
      input.applyShellEvent(item, environmentId);
    },
    {
      onResubscribe: () => {
        if (disposed) {
          return;
        }
        bootstrapGate.reset();
      },
    },
  );

  // Tab lists and activity for every thread; output comes per thread, only
  // where something shows it (docs/terminal.md).
  if (input.descriptor) {
    noteTerminalServerCapabilities(environmentId, input.descriptor.capabilities);
  }
  const unsubTerminalEvent = connectTerminalStreams(environmentId, input.client, (event) => {
    input.applyTerminalEvent(event, environmentId);
  });

  const cleanup = () => {
    disposed = true;
    // No more snapshots can arrive to finish a pending reconnect.
    bootstrapGate.reject(new Error("The computer disconnected before it finished connecting."));
    unsubShell();
    unsubTerminalEvent();
    unsubLifecycle();
    unsubConfig();
  };

  return {
    kind: input.kind,
    environmentId,
    knownEnvironment: input.knownEnvironment,
    client: input.client,
    ensureBootstrapped: () => bootstrapGate.wait(),
    reconnect: async () => {
      bootstrapGate.reset();
      try {
        await input.client.reconnect();
        await input.refreshMetadata?.();
        await bootstrapGate.wait();
      } catch (error) {
        bootstrapGate.reject(error);
        throw error;
      }
    },
    dispose: async () => {
      cleanup();
      await input.client.dispose();
    },
  };
}

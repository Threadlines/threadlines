/**
 * Wire protocol between Threadlines' server (`CursorSdkWorkerClient`) and the
 * long-lived managed Node worker running `@cursor/sdk`.
 *
 * Messages travel as single-line NDJSON objects over stdin (requests) and
 * stdout (responses and streamed events). The worker captures raw stdout before
 * importing `@cursor/sdk` and redirects `process.stdout.write` / `console.*`
 * to stderr so SDK diagnostic logs never corrupt framing.
 *
 * @module provider/cursorSdk/CursorSdkProtocol
 */

export interface CursorSdkModelParameterOption {
  readonly value: string;
  readonly displayName?: string;
}

export interface CursorSdkModelParameterDefinition {
  readonly id: string;
  readonly displayName?: string;
  readonly values: ReadonlyArray<CursorSdkModelParameterOption>;
}

export interface CursorSdkModelVariant {
  readonly params: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly displayName: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly isMaxMode?: boolean;
}

export interface CursorSdkModelListItem {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly parameters?: ReadonlyArray<CursorSdkModelParameterDefinition>;
  readonly variants?: ReadonlyArray<CursorSdkModelVariant>;
}

export interface CursorSdkModelSelection {
  readonly id: string;
  readonly params?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly maxMode?: boolean;
}

export interface CursorSdkTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
}

export interface CursorSdkUsageCost {
  readonly rawCostCents: number;
  readonly chargedCents: number;
}

export interface CursorSdkRunUsage {
  readonly runId: string;
  readonly usage: CursorSdkTokenUsage;
  readonly cost?: CursorSdkUsageCost;
}

export interface CursorSdkAgentUsage {
  readonly usage: CursorSdkTokenUsage;
  readonly cost?: CursorSdkUsageCost;
  readonly runs: ReadonlyArray<CursorSdkRunUsage>;
  /** Local store's `usageRef` for the requested `runId`, when present. */
  readonly runUsageRef?: string;
}

export interface CursorSdkRateLimit {
  readonly limit?: number;
  readonly remaining?: number;
  readonly reset?: number;
}

export interface CursorSdkMcpServerConfig {
  readonly type: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface CursorSdkImageInput {
  readonly data: string;
  readonly mimeType: string;
}

export interface CursorSdkAuthStatusResult {
  readonly authenticated: boolean;
  readonly source: "instanceEnv" | "stored" | "processEnv" | "none";
  readonly email?: string;
  readonly apiKeyName?: string;
  readonly userId?: number;
  readonly apiKeyExpiresAtMs?: number;
  readonly backendUrl?: string;
}

export interface CursorSdkLoginResult {
  readonly email?: string;
  readonly apiKeyExpiresAtMs?: number;
}

export interface CursorSdkWorkspacePrewarmParams {
  readonly cwd: string;
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
  readonly hostMcpBridgeUrls?: ReadonlyArray<string>;
}

export interface CursorSdkMcpElicitationRequest {
  readonly serverName: string;
  readonly toolCallId: string;
  readonly toolName?: string;
  readonly mode: "url";
  readonly elicitationId: string;
  readonly url: string;
  readonly host: string;
  readonly message: string;
}

export interface CursorSdkMcpElicitationResponse {
  readonly action: "accept" | "decline" | "cancel";
}

export type CursorSdkToolApprovalRequest = {
  readonly toolCallId?: string;
  readonly reason?: string;
} & (
  | { readonly kind: "shell"; readonly command: string; readonly workingDirectory: string }
  | {
      readonly kind: "write";
      readonly path: string;
      readonly isNewFile: boolean;
      readonly diff: string;
    }
  | { readonly kind: "delete" | "read"; readonly path: string }
  | {
      readonly kind: "mcp";
      readonly serverName: string;
      readonly toolName: string;
      readonly args: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "unknown"; readonly original: Readonly<Record<string, unknown>> }
);

export type CursorSdkToolApprovalDecision =
  | { readonly kind: "approved" }
  | { readonly kind: "rejected"; readonly reason: string; readonly interrupt?: boolean };

export interface CursorSdkAgentCreateParams {
  readonly sessionKey: string;
  readonly cwd: string;
  readonly model: CursorSdkModelSelection;
  readonly mode: "agent" | "plan";
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
  readonly toolApprovalEnabled?: boolean;
  readonly hostMcpBridgeUrls?: ReadonlyArray<string>;
  readonly name?: string;
}

export interface CursorSdkAgentResumeParams {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly cwd: string;
  readonly model: CursorSdkModelSelection;
  readonly mode: "agent" | "plan";
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
  readonly toolApprovalEnabled?: boolean;
  readonly hostMcpBridgeUrls?: ReadonlyArray<string>;
}

export interface CursorSdkAgentSendParams {
  readonly sessionKey: string;
  readonly text: string;
  readonly images?: ReadonlyArray<CursorSdkImageInput>;
  readonly model?: CursorSdkModelSelection;
  readonly mode?: "agent" | "plan";
  readonly mcpServers?: Readonly<Record<string, CursorSdkMcpServerConfig>>;
  readonly force?: boolean;
}

export interface CursorSdkAgentSteerParams {
  readonly sessionKey: string;
  readonly text: string;
}

export interface CursorSdkAgentCancelParams {
  readonly sessionKey: string;
}

export interface CursorSdkAgentSummarizeParams {
  readonly sessionKey: string;
  /** How long a stopped send may still take to end before this fails, untouched. */
  readonly startWaitMs: number;
}

export interface CursorSdkAgentRewindParams {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly targetRunId: string;
  /** How long a stopped send may still take to end before this fails, untouched. */
  readonly startWaitMs: number;
}

export interface CursorSdkAgentCloseParams {
  readonly sessionKey: string;
  readonly deleteFromStore?: boolean;
}

export interface CursorSdkAgentUsageParams {
  readonly sessionKey: string;
  readonly agentId: string;
  readonly runId?: string;
}

export interface CursorSdkTextGenParams {
  readonly prompt: string;
  readonly model: CursorSdkModelSelection;
}

export interface CursorSdkRequestMap {
  readonly ping: {
    readonly params: Record<string, never>;
    readonly result: { readonly ok: true; readonly sdkVersion: string };
  };
  readonly "auth.status": {
    readonly params: { readonly fetchIdentity?: boolean };
    readonly result: CursorSdkAuthStatusResult;
  };
  readonly "auth.login": {
    readonly params: { readonly apiKeyName?: string };
    readonly result: CursorSdkLoginResult;
  };
  readonly "auth.login.cancel": {
    readonly params: { readonly loginRequestId: string };
    readonly result: { readonly cancelled: boolean };
  };
  readonly "auth.logout": {
    readonly params: Record<string, never>;
    readonly result: { readonly ok: true };
  };
  readonly "models.list": {
    readonly params: Record<string, never>;
    readonly result: { readonly models: ReadonlyArray<CursorSdkModelListItem> };
  };
  readonly "workspace.prewarm": {
    readonly params: CursorSdkWorkspacePrewarmParams;
    readonly result: { readonly warmed: boolean; readonly cacheHit?: boolean };
  };
  readonly "workspace.release": {
    readonly params: { readonly cwd: string };
    readonly result: { readonly released: number };
  };
  readonly "agent.create": {
    readonly params: CursorSdkAgentCreateParams;
    /** `sdkVersion` is what this worker loaded: a newer one may be installed already. */
    readonly result: { readonly agentId: string; readonly sdkVersion?: string };
  };
  readonly "agent.resume": {
    readonly params: CursorSdkAgentResumeParams;
    readonly result: {
      readonly resumed: boolean;
      readonly agentId?: string;
      readonly sdkVersion?: string;
    };
  };
  readonly "agent.send": {
    readonly params: CursorSdkAgentSendParams;
    readonly result: { readonly runId: string; readonly requestId?: string };
  };
  readonly "agent.elicitation.respond": {
    readonly params: {
      readonly sessionKey: string;
      readonly elicitationRequestId: string;
      readonly response: CursorSdkMcpElicitationResponse;
    };
    readonly result: { readonly resolved: boolean };
  };
  readonly "agent.approval.respond": {
    readonly params: {
      readonly sessionKey: string;
      readonly approvalId: string;
      readonly decision: CursorSdkToolApprovalDecision;
    };
    readonly result: { readonly resolved: boolean };
  };
  readonly "agent.steer": {
    readonly params: CursorSdkAgentSteerParams;
    readonly result: { readonly outcome: "complete_delivered" | "revert_to_followup" | "queued" };
  };
  readonly "agent.cancel": {
    readonly params: CursorSdkAgentCancelParams;
    readonly result: { readonly cancelled: boolean };
  };
  /** Ends one background command. Its end arrives as `background.ended`. */
  readonly "agent.background.stop": {
    readonly params: { readonly sessionKey: string; readonly taskId: string };
    readonly result: { readonly stopping: boolean };
  };
  readonly "agent.summarize": {
    readonly params: CursorSdkAgentSummarizeParams;
    readonly result: { readonly runId: string; readonly requestId?: string };
  };
  readonly "agent.rewind": {
    readonly params: CursorSdkAgentRewindParams;
    readonly result: { readonly rolledBack: boolean; readonly clearedAll?: boolean };
  };
  readonly "agent.close": {
    readonly params: CursorSdkAgentCloseParams;
    readonly result: { readonly closed: boolean };
  };
  readonly "agent.usage": {
    readonly params: CursorSdkAgentUsageParams;
    readonly result: CursorSdkAgentUsage;
  };
  readonly "textgen.run": {
    readonly params: CursorSdkTextGenParams;
    readonly result: { readonly text: string; readonly usage?: CursorSdkTokenUsage };
  };
  /** Ends a `textgen.run` nobody waits for any more, by the id of its request. */
  readonly "textgen.cancel": {
    readonly params: { readonly requestId: string };
    readonly result: { readonly cancelled: boolean };
  };
  readonly shutdown: {
    readonly params: Record<string, never>;
    readonly result: { readonly ok: true };
  };
}

export type CursorSdkMethod = keyof CursorSdkRequestMap;

export interface CursorSdkWireError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  readonly isRetryable?: boolean;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly rateLimit?: CursorSdkRateLimit;
}

export type CursorSdkWorkerEvent =
  | {
      readonly type: "auth.login.url";
      readonly loginRequestId: string;
      readonly url: string;
    }
  | {
      readonly type: "run.elicitation_request";
      readonly sessionKey: string;
      readonly runId: string;
      readonly elicitationRequestId: string;
      readonly request: CursorSdkMcpElicitationRequest;
    }
  | {
      readonly type: "run.elicitation_aborted";
      readonly sessionKey: string;
      readonly runId: string;
      readonly elicitationRequestId: string;
    }
  | {
      readonly type: "run.approval_request";
      readonly sessionKey: string;
      readonly runId: string;
      readonly approvalId: string;
      readonly request: CursorSdkToolApprovalRequest;
    }
  | {
      readonly type: "run.approval_aborted";
      readonly sessionKey: string;
      readonly runId: string;
      readonly approvalId: string;
    }
  | {
      readonly type: "run.delta";
      readonly sessionKey: string;
      readonly runId: string;
      readonly update: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "run.sdk_message";
      readonly sessionKey: string;
      readonly runId: string;
      readonly message: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "run.connection_state";
      readonly sessionKey: string;
      readonly state: "connected" | "reconnecting";
      readonly attempt?: number;
      readonly errorClass?: string;
      readonly stallAborted?: boolean;
    }
  /** A command the agent left running in the background. It can outlive the run that started it. */
  | {
      readonly type: "background.started";
      readonly sessionKey: string;
      readonly taskId: string;
      readonly command: string;
      readonly title?: string;
      readonly toolCallId?: string;
    }
  | {
      readonly type: "background.ended";
      readonly sessionKey: string;
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
    }
  | {
      readonly type: "run.completed";
      readonly sessionKey: string;
      readonly runId: string;
      readonly status: "finished" | "error" | "cancelled";
      readonly result?: string;
      readonly modelId?: string;
      readonly error?: CursorSdkWireError;
      readonly usage?: CursorSdkTokenUsage;
      readonly durationMs?: number;
    }
  | {
      readonly type: "worker.exited";
      readonly detail: string;
      /** Threadlines stopped it to load another SDK version: nothing went wrong. */
      readonly planned?: true;
    };

export type CursorSdkWorkerInboundFrame =
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: false;
      readonly error: CursorSdkWireError;
    }
  | {
      readonly type: "event";
      readonly event: CursorSdkWorkerEvent;
    };

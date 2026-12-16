import * as Schema from "effect/Schema";

import * as AcpSchema from "./schema.ts";

const isJson = Schema.is(Schema.Json);

export class AcpSpawnError extends Schema.TaggedError<AcpSpawnError>()("AcpSpawnError", {
  command: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.command
      ? `Failed to spawn ACP process for command: ${this.command}`
      : "Failed to spawn ACP process";
  }
}

export class AcpProcessExitedError extends Schema.TaggedError<AcpProcessExitedError>()(
  "AcpProcessExitedError",
  {
    code: Schema.optional(Schema.Number),
    signal: Schema.optional(Schema.String),
    stderr: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    const base =
      this.code !== undefined
        ? `ACP process exited with code ${this.code}`
        : this.signal !== undefined
          ? `ACP process exited with signal ${this.signal}`
          : "ACP process exited";
    const stderr = this.stderr?.trim();
    return stderr ? `${base}: ${stderr}` : base;
  }
}

export class AcpProtocolParseError extends Schema.TaggedError<AcpProtocolParseError>()(
  "AcpProtocolParseError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Failed to parse ACP protocol message: ${this.detail}`;
  }
}

export class AcpTransportError extends Schema.TaggedError<AcpTransportError>()(
  "AcpTransportError",
  {
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `ACP transport error: ${this.detail}`;
  }
}

export class AcpRequestError extends Schema.TaggedError<AcpRequestError>()("AcpRequestError", {
  code: AcpSchema.ErrorCode,
  errorMessage: Schema.String,
  data: Schema.optional(Schema.Unknown),
}) {
  override get message() {
    return this.errorMessage;
  }

  static fromProtocolError(error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  }) {
    return new AcpRequestError({
      code: error.code,
      errorMessage: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    });
  }

  static parseError(message = "Parse error", data?: unknown) {
    return new AcpRequestError({
      code: -32700,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static invalidRequest(message = "Invalid request", data?: unknown) {
    return new AcpRequestError({
      code: -32600,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static methodNotFound(method: string) {
    return new AcpRequestError({
      code: -32601,
      errorMessage: `Method not found: ${method}`,
    });
  }

  static invalidParams(message = "Invalid params", data?: unknown) {
    return new AcpRequestError({
      code: -32602,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static internalError(message = "Internal error", data?: unknown) {
    return new AcpRequestError({
      code: -32603,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static authRequired(message = "Authentication required", data?: unknown) {
    return new AcpRequestError({
      code: -32000,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static requestCancelled(message = "Request cancelled", data?: unknown) {
    return new AcpRequestError({
      code: -32800,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static resourceNotFound(message = "Resource not found", data?: unknown) {
    return new AcpRequestError({
      code: -32002,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static quotaExceeded(message = "Quota exceeded", data?: unknown) {
    return new AcpRequestError({
      code: -32003,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  static overloaded(message = "Overloaded", data?: unknown) {
    return new AcpRequestError({
      code: -32004,
      errorMessage: message,
      ...(data !== undefined ? { data } : {}),
    });
  }

  toProtocolError() {
    const data = isJson(this.data) ? this.data : undefined;
    return AcpSchema.Error.make({
      code: this.code,
      message: this.errorMessage,
      ...(data !== undefined ? { data } : {}),
    });
  }
}

export const AcpError = Schema.Union([
  AcpRequestError,
  AcpSpawnError,
  AcpProcessExitedError,
  AcpProtocolParseError,
  AcpTransportError,
]);

export type AcpError = typeof AcpError.Type;

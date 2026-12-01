import * as Schema from "effect/Schema";

import * as Generated from "./_generated/schema.gen.ts";

export * from "./_generated/schema.gen.ts";
export * from "./_generated/meta.gen.ts";

const MetaField = Schema.optionalKey(
  Schema.Union([Schema.Record(Schema.String, Schema.Json), Schema.Null]),
);

/**
 * Legacy ACP v0.11 `env_var` authentication method, removed from the schema in
 * `schema-v1.35.0` in favor of `providers/*` but still advertised by older
 * community ACP agents during `initialize`.
 */
export const AuthEnvVar = Schema.Struct({
  _meta: MetaField,
  label: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
  name: Schema.String,
  optional: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(Schema.Boolean),
});
export type AuthEnvVar = typeof AuthEnvVar.Type;

export const AuthMethodEnvVar = Schema.Struct({
  _meta: MetaField,
  description: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
  id: Schema.String,
  link: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
  name: Schema.String,
  type: Schema.Literal("env_var"),
  vars: Schema.Array(AuthEnvVar),
});
export type AuthMethodEnvVar = typeof AuthMethodEnvVar.Type;

// Order matters: `AuthMethodEnvVar` must precede `Generated.AuthMethod` (whose
// default `AuthMethodAgent` branch has no `type` discriminator and would strip `vars`).
export const AuthMethod = Schema.Union([AuthMethodEnvVar, Generated.AuthMethod]);
export type AuthMethod = typeof AuthMethod.Type;

/**
 * Legacy ACP v0.11 model state and `session/set_model` RPC payloads, removed
 * from the schema in `schema-v1.35.0` in favor of `configOptions` but still
 * returned by older ACP agents (e.g. Grok).
 */
export const ModelInfo = Schema.Struct({
  _meta: MetaField,
  description: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
  modelId: Schema.String,
  name: Schema.String,
});
export type ModelInfo = typeof ModelInfo.Type;

export const SessionModelState = Schema.Struct({
  _meta: MetaField,
  availableModels: Schema.Array(ModelInfo),
  currentModelId: Schema.String,
});
export type SessionModelState = typeof SessionModelState.Type;

export const SetSessionModelRequest = Schema.Struct({
  _meta: MetaField,
  modelId: Schema.String,
  sessionId: Schema.String,
});
export type SetSessionModelRequest = typeof SetSessionModelRequest.Type;

export const SetSessionModelResponse = Schema.Struct({
  _meta: MetaField,
});
export type SetSessionModelResponse = typeof SetSessionModelResponse.Type;

const LegacyModelsField = Schema.optionalKey(Schema.Union([SessionModelState, Schema.Null]));

/**
 * Unstable ACP capability (`sessionCapabilities.additionalDirectories`) advertised
 * by agents that accept extra workspace roots on `session/new`, `session/load`,
 * and `session/resume`. Kept outside `_generated/schema.gen.ts` so upstream
 * regeneration does not drop it.
 */
export const SessionAdditionalDirectoriesCapabilities = Schema.Struct({
  _meta: MetaField,
});
export type SessionAdditionalDirectoriesCapabilities =
  typeof SessionAdditionalDirectoriesCapabilities.Type;

export const SessionCapabilities = Schema.Struct({
  ...Generated.SessionCapabilities.fields,
  additionalDirectories: Schema.optionalKey(
    Schema.Union([SessionAdditionalDirectoriesCapabilities, Schema.Null]),
  ),
});
export type SessionCapabilities = typeof SessionCapabilities.Type;

export const AgentCapabilities = Schema.Struct({
  ...Generated.AgentCapabilities.fields,
  sessionCapabilities: Schema.optionalKey(SessionCapabilities),
});
export type AgentCapabilities = typeof AgentCapabilities.Type;

export const InitializeResponse = Schema.Struct({
  ...Generated.InitializeResponse.fields,
  agentCapabilities: Schema.optionalKey(AgentCapabilities),
  authMethods: Schema.optionalKey(Schema.Array(AuthMethod)),
});
export type InitializeResponse = typeof InitializeResponse.Type;

const AdditionalDirectoriesField = Schema.optionalKey(Schema.Array(Schema.String));

export const NewSessionRequest = Schema.Struct({
  ...Generated.NewSessionRequest.fields,
  additionalDirectories: AdditionalDirectoriesField,
});
export type NewSessionRequest = typeof NewSessionRequest.Type;

export const LoadSessionRequest = Schema.Struct({
  ...Generated.LoadSessionRequest.fields,
  additionalDirectories: AdditionalDirectoriesField,
});
export type LoadSessionRequest = typeof LoadSessionRequest.Type;

export const ResumeSessionRequest = Schema.Struct({
  ...Generated.ResumeSessionRequest.fields,
  additionalDirectories: AdditionalDirectoriesField,
});
export type ResumeSessionRequest = typeof ResumeSessionRequest.Type;

export const NewSessionResponse = Schema.Struct({
  ...Generated.NewSessionResponse.fields,
  models: LegacyModelsField,
});
export type NewSessionResponse = typeof NewSessionResponse.Type;

export const LoadSessionResponse = Schema.Struct({
  ...Generated.LoadSessionResponse.fields,
  models: LegacyModelsField,
});
export type LoadSessionResponse = typeof LoadSessionResponse.Type;

export const ResumeSessionResponse = Schema.Struct({
  ...Generated.ResumeSessionResponse.fields,
  models: LegacyModelsField,
});
export type ResumeSessionResponse = typeof ResumeSessionResponse.Type;

/**
 * Tolerant fallback for `elicitation/create` requests that omit `requestId`,
 * `sessionId`, or `elicitationId` (some agents send minimal URL elicitations
 * during `authenticate`).
 */
export const CreateElicitationRequestFallback = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    mode: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    url: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    sessionId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    requestId: Schema.optionalKey(Schema.Union([Generated.RequestId, Schema.Null])),
    elicitationId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    requestedSchema: Schema.optionalKey(
      Schema.Union([Schema.Record(Schema.String, Schema.Json), Schema.Null]),
    ),
    _meta: MetaField,
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export type CreateElicitationRequestFallback = typeof CreateElicitationRequestFallback.Type;

export const CreateElicitationRequest = Schema.Union([
  Generated.CreateElicitationRequest,
  CreateElicitationRequestFallback,
]);
export type CreateElicitationRequest = typeof CreateElicitationRequest.Type;

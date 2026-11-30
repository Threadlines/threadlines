import * as Schema from "effect/Schema";

import * as Generated from "./_generated/schema.gen.ts";

export * from "./_generated/schema.gen.ts";
export * from "./_generated/meta.gen.ts";

const MetaField = Schema.optionalKey(
  Schema.Union([Schema.Record(Schema.String, Schema.Unknown), Schema.Null]),
);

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

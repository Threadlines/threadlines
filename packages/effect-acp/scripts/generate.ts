#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { make as makeJsonSchemaGenerator } from "@effect/openapi-generator/JsonSchemaGenerator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const CURRENT_SCHEMA_RELEASE = "schema-v1.39.0";

interface GenerateCommandError {
  readonly _tag: "GenerateCommandError";
  readonly message: string;
}

interface GeneratedPaths {
  readonly generatedDir: string;
  readonly upstreamSchemaPath: string;
  readonly upstreamMetaPath: string;
  readonly schemaOutputPath: string;
  readonly metaOutputPath: string;
}

const UpstreamJsonSchemaSchema = Schema.Struct({
  $defs: Schema.Record(Schema.String, Schema.Json),
});
const MetaJsonSchema = Schema.Struct({
  agentMethods: Schema.Record(Schema.String, Schema.String),
  clientMethods: Schema.Record(Schema.String, Schema.String),
  version: Schema.Union([Schema.Number, Schema.String]),
});
const encodeAgentMethods = Schema.encodeEffect(
  Schema.fromJsonString(MetaJsonSchema.fields.agentMethods),
);
const encodeClientMethods = Schema.encodeEffect(
  Schema.fromJsonString(MetaJsonSchema.fields.clientMethods),
);
const encodeVersion = Schema.encodeEffect(Schema.fromJsonString(MetaJsonSchema.fields.version));

const decodeUpstreamSchema = Schema.decodeEffect(Schema.fromJsonString(UpstreamJsonSchemaSchema));
const decodeMetaJson = Schema.decodeEffect(Schema.fromJsonString(MetaJsonSchema));

const getGeneratedPaths = Effect.fn("getGeneratedPaths")(function* () {
  const path = yield* Path.Path;
  const generatedDir = path.join(import.meta.dirname, "..", "src", "_generated");
  return {
    generatedDir,
    upstreamSchemaPath: path.join(generatedDir, "upstream-schema.json"),
    upstreamMetaPath: path.join(generatedDir, "upstream-meta.json"),
    schemaOutputPath: path.join(generatedDir, "schema.gen.ts"),
    metaOutputPath: path.join(generatedDir, "meta.gen.ts"),
  } satisfies GeneratedPaths;
});

const ensureGeneratedDir = Effect.fn("ensureGeneratedDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { generatedDir } = yield* getGeneratedPaths();

  yield* fs.makeDirectory(generatedDir, { recursive: true });
});

const downloadFile = Effect.fn("downloadFile")(function* (url: string, outputPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs.makeDirectory(path.dirname(outputPath), { recursive: true });

  const text = yield* HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
  );

  yield* fs.writeFileString(outputPath, text);
});

const downloadSchemas = Effect.fn("downloadSchemas")(function* (tag: string) {
  const { upstreamMetaPath, upstreamSchemaPath } = yield* getGeneratedPaths();
  const fs = yield* FileSystem.FileSystem;
  const baseUrl = `https://github.com/agentclientprotocol/agent-client-protocol/releases/download/${tag}`;

  yield* downloadFile(`${baseUrl}/schema.unstable.json`, upstreamSchemaPath);
  yield* downloadFile(`${baseUrl}/meta.unstable.json`, upstreamMetaPath);

  yield* Effect.addFinalizer(() =>
    Effect.all([fs.remove(upstreamSchemaPath), fs.remove(upstreamMetaPath)]).pipe(
      Effect.ignoreCause({ log: true }),
    ),
  );
});

const readFileString = Effect.fn("readJsonFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath);
});

const writeGeneratedFiles = Effect.fn("writeGeneratedFiles")(function* (
  schemaOutput: string,
  metaOutput: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { metaOutputPath, schemaOutputPath } = yield* getGeneratedPaths();

  yield* fs.writeFileString(schemaOutputPath, schemaOutput);
  yield* fs.writeFileString(metaOutputPath, metaOutput);
});

function collectSchemaEntries(
  chunk: string,
): ReadonlyArray<{ readonly name: string; readonly code: string }> {
  const lines = chunk
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"));
  const entries: Array<{ name: string; code: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const typeLine = lines[index];
    if (!typeLine?.startsWith("export type ")) {
      continue;
    }

    const constLine = lines[index + 1];
    if (!constLine?.startsWith("export const ")) {
      throw new Error(`Malformed generator output near: ${typeLine}`);
    }

    const match = /^export type ([A-Za-z0-9_]+)/.exec(typeLine);
    if (!match?.[1]) {
      throw new Error(`Could not extract schema name from: ${typeLine}`);
    }

    entries.push({
      name: match[1],
      code: `${typeLine}\n${constLine}`,
    });
    index += 1;
  }

  return entries;
}

function normalizeNullableTypes(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(normalizeNullableTypes);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const normalizedEntries = Object.entries(value).map(([key, child]) => [
    key,
    normalizeNullableTypes(child),
  ]);
  const normalizedObject = Object.fromEntries(normalizedEntries) as Record<string, Schema.Json>;
  const typeValue = normalizedObject.type;

  if (!Array.isArray(typeValue)) {
    return normalizedObject;
  }

  const normalizedTypes = typeValue.filter((entry): entry is string => typeof entry === "string");
  if (normalizedTypes.length !== typeValue.length || !normalizedTypes.includes("null")) {
    return normalizedObject;
  }

  const nonNullTypes = normalizedTypes.filter((entry) => entry !== "null");
  if (nonNullTypes.length !== 1) {
    return normalizedObject;
  }
  const nonNullType = nonNullTypes[0]!;

  const nextObject: Record<string, Schema.Json> = {};
  for (const [key, child] of Object.entries(normalizedObject)) {
    if (key !== "type") {
      nextObject[key] = child;
    }
  }

  return {
    anyOf: [
      {
        ...nextObject,
        type: nonNullType,
      },
      { type: "null" },
    ],
  };
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SUBSCHEMA_KEYS = new Set([
  "items",
  "prefixItems",
  "additionalProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
]);
const SUBSCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "definitions", "$defs"]);

function mapSubschemas(
  schema: Schema.JsonObject,
  transform: (child: Schema.Json) => Schema.Json,
): Record<string, Schema.Json> {
  return Object.fromEntries(
    Object.entries(schema).map(([key, child]) => {
      if (SUBSCHEMA_MAP_KEYS.has(key) && isJsonObject(child)) {
        return [
          key,
          Object.fromEntries(Object.entries(child).map(([name, sub]) => [name, transform(sub)])),
        ];
      }
      if (SUBSCHEMA_KEYS.has(key)) {
        return [key, Array.isArray(child) ? child.map(transform) : transform(child)];
      }
      return [key, child];
    }),
  );
}

function rewriteDefsRefs(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(rewriteDefsRefs);
  }
  if (!isJsonObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#/$defs/")) {
        return [key, `#/components/schemas/${child.slice("#/$defs/".length)}`];
      }
      return [key, rewriteDefsRefs(child)];
    }),
  ) as Schema.Json;
}

/**
 * Effect 4.1 rejects JSON Schema keywords it cannot represent (`not` on
 * fallback union variants, `if`/`then`/`else` cross-field checks, and
 * `unevaluatedProperties`). Drop the exclusion/conditional checks (Effect
 * unions try literal branches before fallbacks) and map
 * `unevaluatedProperties: true` to `additionalProperties: true`, then close
 * unspecified objects so they emit plain `Schema.Struct`s.
 */
function closeUnspecifiedObjects(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(closeUnspecifiedObjects);
  }
  if (!isJsonObject(value)) {
    return value;
  }

  const next = mapSubschemas(value, closeUnspecifiedObjects);
  delete next.not;
  delete next.if;
  delete next.then;
  delete next.else;
  if ("unevaluatedProperties" in next) {
    const { unevaluatedProperties, ...rest } = next;
    if (unevaluatedProperties === true && !("additionalProperties" in rest)) {
      return { ...rest, additionalProperties: true };
    }
    return rest;
  }
  return isJsonObject(next.properties) && !("additionalProperties" in next)
    ? { ...next, additionalProperties: false }
    : next;
}

function mergeObjectWithAlternative(
  shared: Record<string, Schema.Json>,
  alternative: Schema.JsonObject,
): Schema.JsonObject {
  const sharedProperties = isJsonObject(shared.properties) ? shared.properties : {};
  const altProperties = isJsonObject(alternative.properties) ? alternative.properties : {};
  const sharedRequired = Array.isArray(shared.required) ? shared.required : [];
  const altRequired = Array.isArray(alternative.required) ? alternative.required : [];
  const required = [...new Set([...sharedRequired, ...altRequired])];
  const sharedAllOf = Array.isArray(shared.allOf) ? shared.allOf : [];
  const altAllOf = Array.isArray(alternative.allOf) ? alternative.allOf : [];
  const allOf = [...sharedAllOf, ...altAllOf];

  const merged: Record<string, Schema.Json> = {
    ...shared,
    ...alternative,
    properties: {
      ...sharedProperties,
      ...altProperties,
    },
  };
  delete merged.discriminator;
  if (required.length > 0) {
    merged.required = required;
  } else {
    delete merged.required;
  }
  if (allOf.length > 0) {
    merged.allOf = allOf;
  } else {
    delete merged.allOf;
  }
  return merged;
}

const COMPONENT_REF_PREFIX = "#/components/schemas/";

function refTargetName(entry: Schema.Json): string | undefined {
  if (!isJsonObject(entry) || typeof entry.$ref !== "string") return undefined;
  return entry.$ref.startsWith(COMPONENT_REF_PREFIX)
    ? entry.$ref.slice(COMPONENT_REF_PREFIX.length)
    : undefined;
}

/**
 * Effect 4.1 refuses to intersect an object with choices (such as nullable
 * fields) against a `oneOf`/`anyOf` union, and intersecting two closed objects
 * via `allOf` yields `never` whenever either side adds a discriminator field.
 * Flatten object `allOf` refs into the enclosing object and push shared object
 * properties down into each `oneOf`/`anyOf` branch before closing objects.
 */
function distributeObjectAlternatives(
  value: Schema.Json,
  definitions: Readonly<Record<string, Schema.Json>>,
  seen: ReadonlySet<string> = new Set(),
): Schema.Json {
  if (Array.isArray(value)) {
    return value.map((entry) => distributeObjectAlternatives(entry, definitions, seen));
  }
  if (!isJsonObject(value)) {
    return value;
  }

  const next: Record<string, Schema.Json> = mapSubschemas(value, (child) =>
    distributeObjectAlternatives(child, definitions, seen),
  );

  // When an object schema combines its own `properties` with `allOf` refs
  // (e.g. a tagged union variant `{ properties: { outcome: "selected" }, allOf: [$ref] }`),
  // inline each non-cyclic ref so both sides share one flat `properties` map
  // (or distribute across the target's union branches).
  if (isJsonObject(next.properties) && Array.isArray(next.allOf)) {
    const expandableIndex = next.allOf.findIndex((entry) => {
      const targetName = refTargetName(entry);
      if (!targetName || seen.has(targetName)) return false;
      const target = definitions[targetName];
      return (
        isJsonObject(target) &&
        (isJsonObject(target.properties) ||
          Array.isArray(target.anyOf) ||
          Array.isArray(target.oneOf))
      );
    });
    if (expandableIndex !== -1) {
      const targetName = refTargetName(next.allOf[expandableIndex]!)!;
      const nextSeen = new Set(seen);
      nextSeen.add(targetName);
      const target = distributeObjectAlternatives(
        definitions[targetName]!,
        definitions,
        nextSeen,
      ) as Schema.JsonObject;
      const remainingAllOf = next.allOf.filter((_, i) => i !== expandableIndex);
      const base: Record<string, Schema.Json> = { ...next };
      if (remainingAllOf.length > 0) {
        base.allOf = remainingAllOf;
      } else {
        delete base.allOf;
      }
      const unionKey = Array.isArray(target.anyOf)
        ? "anyOf"
        : Array.isArray(target.oneOf)
          ? "oneOf"
          : undefined;
      if (unionKey) {
        return distributeObjectAlternatives(
          {
            [unionKey]: (target[unionKey] as ReadonlyArray<Schema.Json>).map((branch) =>
              isJsonObject(branch) ? mergeObjectWithAlternative(base, branch) : branch,
            ),
          },
          definitions,
          nextSeen,
        );
      }
      // Target is an object schema: keep the enclosing schema's discriminator
      // fields first and let them take precedence over target's fields.
      const baseProperties = isJsonObject(base.properties) ? base.properties : {};
      const targetProperties = isJsonObject(target.properties) ? target.properties : {};
      const merged = mergeObjectWithAlternative(target, base);
      return distributeObjectAlternatives(
        {
          ...merged,
          properties: {
            ...baseProperties,
            ...targetProperties,
            ...baseProperties,
          },
        },
        definitions,
        nextSeen,
      );
    }
  }

  const alternativesKey = "anyOf" in next ? "anyOf" : "oneOf" in next ? "oneOf" : undefined;
  const nested = alternativesKey ? next[alternativesKey] : undefined;
  if (!alternativesKey || !Array.isArray(nested) || !isJsonObject(next.properties)) {
    return next;
  }

  const alternatives = nested.flatMap((alternative) => {
    if (!isJsonObject(alternative)) return [alternative];
    const inner = alternative.anyOf ?? alternative.oneOf;
    return Array.isArray(inner) && !("properties" in alternative) ? inner : [alternative];
  });
  if (!alternatives.every(isJsonObject)) {
    return next;
  }

  const { [alternativesKey]: _alternatives, ...shared } = next;
  return distributeObjectAlternatives(
    {
      [alternativesKey]: alternatives.map((alternative) =>
        mergeObjectWithAlternative(shared, alternative),
      ),
    },
    definitions,
    seen,
  );
}

const generateSchemas = Effect.fn("generateSchemas")(function* (skipDownload: boolean) {
  const { upstreamMetaPath, upstreamSchemaPath } = yield* getGeneratedPaths();

  yield* ensureGeneratedDir();

  if (!skipDownload) {
    yield* Effect.log(`Downloading ACP schema assets for ${CURRENT_SCHEMA_RELEASE}`);
    yield* downloadSchemas(CURRENT_SCHEMA_RELEASE);
  }

  const upstreamSchema = yield* readFileString(upstreamSchemaPath).pipe(
    Effect.flatMap(decodeUpstreamSchema),
  );
  const upstreamMeta = yield* readFileString(upstreamMetaPath).pipe(Effect.flatMap(decodeMetaJson));
  const normalizedDefinitions: Record<string, Schema.Json> = Object.fromEntries(
    Object.entries(upstreamSchema.$defs).map(([name, schema]) => [
      name,
      rewriteDefsRefs(normalizeNullableTypes(schema)),
    ]),
  );

  // Agents ship dialect stop reasons beyond the spec enum (fx says `refused`,
  // `max_output_tokens`, `max_model_turns`); opening StopReason lets unknown
  // labels pass through instead of failing the whole prompt response.
  if (isJsonObject(normalizedDefinitions.StopReason)) {
    const stopReason = normalizedDefinitions.StopReason;
    normalizedDefinitions.StopReason = {
      ...(stopReason.description !== undefined ? { description: stopReason.description } : {}),
      anyOf: [stopReason, { type: "string" }],
    };
  }

  // Usage is unstable and agents report only the counts they have (fx omits
  // `totalTokens` and names its cache/reasoning counts differently). Make every
  // count optional and retain fx's field names so decoding never drops them.
  if (
    isJsonObject(normalizedDefinitions.Usage) &&
    isJsonObject(normalizedDefinitions.Usage.properties)
  ) {
    const { required: _required, ...usageRest } = normalizedDefinitions.Usage;
    const nullableUint64 = (description: string): Schema.Json => ({
      anyOf: [{ description, type: "integer", format: "uint64", minimum: 0 }, { type: "null" }],
    });
    normalizedDefinitions.Usage = {
      ...usageRest,
      properties: {
        ...normalizedDefinitions.Usage.properties,
        cacheReadTokens: nullableUint64("fx's name for cachedReadTokens."),
        cacheWriteTokens: nullableUint64("fx's name for cachedWriteTokens."),
        reasoningTokens: nullableUint64("fx's name for thoughtTokens."),
      },
    };
  }

  // schema-v1.39.0 moved token counts from the prompt response to `token_usage`
  // updates. Agents released before that still answer with `usage`, so keep it:
  // decoding would otherwise drop the turn's counts without an error.
  const promptResponse = normalizedDefinitions.PromptResponse;
  if (
    isJsonObject(promptResponse) &&
    isJsonObject(promptResponse.properties) &&
    normalizedDefinitions.Usage !== undefined
  ) {
    normalizedDefinitions.PromptResponse = {
      ...promptResponse,
      properties: {
        ...promptResponse.properties,
        usage: {
          description: "Token usage for this turn, from agents older than schema-v1.39.0.",
          anyOf: [{ $ref: `${COMPONENT_REF_PREFIX}Usage` }, { type: "null" }],
        },
      },
    };
  }

  // Two passes so definitions referenced via `allOf` (like ElicitationFormMode)
  // are already distributed into unions before their callers expand them.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [name, schema] of Object.entries(normalizedDefinitions)) {
      normalizedDefinitions[name] = distributeObjectAlternatives(schema, normalizedDefinitions);
    }
  }
  for (const [name, schema] of Object.entries(normalizedDefinitions)) {
    normalizedDefinitions[name] = closeUnspecifiedObjects(schema);
  }

  const sortedEntries = Object.entries(normalizedDefinitions).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  const generatedEntries = new Map<string, string>();
  const generator = makeJsonSchemaGenerator();

  for (const [name, schema] of sortedEntries) {
    generator.addSchema(name, schema as never);
  }

  const output = generator.generate("openapi-3.1", normalizedDefinitions as never, false).trim();
  if (output.length > 0) {
    for (const entry of collectSchemaEntries(output)) {
      if (!generatedEntries.has(entry.name)) {
        generatedEntries.set(entry.name, entry.code);
      }
    }
  }

  const prelude = [
    `// This file is generated by the effect-acp package. Do not edit manually.`,
    `// Current ACP schema release: ${CURRENT_SCHEMA_RELEASE}`,
    "",
  ];

  const schemaOutput = [
    ...prelude,
    'import * as Schema from "effect/Schema";',
    "",
    [...generatedEntries.values()].join("\n\n"),
    "",
  ].join("\n");

  const metaOutput = [
    ...prelude,
    `export const AGENT_METHODS = ${yield* encodeAgentMethods(upstreamMeta.agentMethods)} as const;`,
    "",
    `export const CLIENT_METHODS = ${yield* encodeClientMethods(upstreamMeta.clientMethods)} as const;`,
    "",
    `export const PROTOCOL_VERSION = ${yield* encodeVersion(upstreamMeta.version)} as const;`,
    "",
  ].join("\n");

  yield* writeGeneratedFiles(schemaOutput, metaOutput);
  yield* Effect.log(
    `Generated ${generatedEntries.size} ACP schemas from ${CURRENT_SCHEMA_RELEASE}`,
  );

  const { generatedDir } = yield* getGeneratedPaths();
  yield* Effect.service(ChildProcessSpawner.ChildProcessSpawner).pipe(
    Effect.flatMap((spawner) => spawner.spawn(ChildProcess.make("vp", ["fmt", generatedDir]))),
    Effect.flatMap((child) => child.exitCode),
    Effect.tap((code) =>
      code === 0
        ? Effect.void
        : Effect.fail<GenerateCommandError>({
            _tag: "GenerateCommandError",
            message: `vp fmt failed with exit code ${code}`,
          }),
    ),
  );
});

const generateCommand = Command.make(
  "generate",
  {
    skipDownload: Flag.Boolean("skip-download").pipe(Flag.withDefault(false)),
  },
  ({ skipDownload }) => generateSchemas(skipDownload),
).pipe(Command.withDescription("Generate Effect ACP schemas from the pinned ACP release assets."));

const runtimeLayer = Layer.mergeAll(
  Logger.layer([Logger.consolePretty()]),
  NodeServices.layer,
  FetchHttpClient.layer,
);

Command.run(generateCommand, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide(runtimeLayer),
  NodeRuntime.runMain,
);

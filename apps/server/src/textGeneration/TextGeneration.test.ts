import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import {
  ProviderInstanceRegistry,
  type ProviderInstanceRegistryShape,
} from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../serverSettings.ts";
import { layer as textGenerationLayer, TextGeneration } from "./TextGeneration.ts";

type AgentState = Pick<ServerProvider, "installed" | "status"> & {
  readonly auth: ServerProvider["auth"]["status"];
};

/** Agents that answer a title request with their own name and the model they were given. */
function registryOf(agents: Readonly<Record<string, AgentState>>): ProviderInstanceRegistryShape {
  const instances = Object.entries(agents).map(
    ([driver, { auth, ...state }]) =>
      ({
        instanceId: ProviderInstanceId.make(driver),
        driverKind: ProviderDriverKind.make(driver),
        enabled: true,
        snapshot: { getSnapshot: Effect.succeed({ ...state, auth: { status: auth } }) },
        textGeneration: {
          generateThreadTitle: (input: { modelSelection: { model: string } }) =>
            Effect.succeed({ title: `${driver} ${input.modelSelection.model}` }),
        },
      }) as unknown as ProviderInstance,
  );
  return {
    getInstance: (instanceId: ProviderInstanceId) =>
      Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
    listInstances: Effect.succeed(instances),
  } as unknown as ProviderInstanceRegistryShape;
}

/** A title written with the model settings hand out, given what the user stored. */
const titleWith = (
  agents: Readonly<Record<string, AgentState>>,
  selections: {
    readonly stored: ModelSelection;
    readonly current?: ModelSelection;
    /** The model picked for commits and pull requests. */
    readonly writer?: ModelSelection;
  },
) => {
  const settingsWith = (textGenerationModelSelection: ModelSelection) =>
    Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection,
      sourceControlWriterModelSelection: selections.writer ?? null,
    });
  const current = selections.current ?? selections.stored;
  return Effect.gen(function* () {
    const textGeneration = yield* TextGeneration;
    const { title } = yield* textGeneration.generateThreadTitle({
      cwd: "/repo",
      message: "Fix the cart total",
      modelSelection: current,
    });
    return title;
  }).pipe(
    Effect.provide(
      textGenerationLayer.pipe(
        Layer.provide(Layer.succeed(ProviderInstanceRegistry, registryOf(agents))),
        Layer.provide(
          Layer.succeed(ServerSettingsService, {
            readStored: settingsWith(selections.stored),
            getSettings: settingsWith(current),
          } as unknown as ServerSettingsShape),
        ),
      ),
    ),
  );
};

const builtIn = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;
const ready: AgentState = { installed: true, status: "ready", auth: "authenticated" };
const signedOut: AgentState = { installed: true, status: "warning", auth: "unauthenticated" };

describe("text generation", () => {
  it.effect("writes with a signed-in agent while the automatic pick's agent can't", () =>
    Effect.gen(function* () {
      const codexOut = { codex: signedOut, opencode: ready };
      expect(yield* titleWith(codexOut, { stored: builtIn })).toMatch(/^opencode /u);
      expect(yield* titleWith({ codex: ready, opencode: ready }, { stored: builtIn })).toBe(
        `codex ${builtIn.model}`,
      );

      // Setup turns off a Codex that isn't installed, and settings then hand out
      // the next agent's model, whether or not that agent is signed in.
      const claude = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
      };
      expect(
        yield* titleWith(
          { claudeAgent: signedOut, opencode: ready },
          { stored: builtIn, current: claude },
        ),
      ).toMatch(/^opencode /u);

      // What the user chose is theirs, signed out or not.
      const harder = { ...builtIn, options: [{ id: "reasoningEffort", value: "high" }] };
      expect(yield* titleWith(codexOut, { stored: harder })).toBe(`codex ${builtIn.model}`);
      expect(yield* titleWith(codexOut, { stored: builtIn, writer: builtIn })).toBe(
        `codex ${builtIn.model}`,
      );
      expect(
        yield* titleWith({ claudeAgent: signedOut, opencode: ready }, { stored: claude }),
      ).toBe("claudeAgent claude-haiku-4-5");
    }),
  );
});

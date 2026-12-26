import type { ModelSelection, RuntimeMode } from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
import { useMemo } from "react";

import { useIsPhoneViewport } from "../../hooks/useMediaQuery";
import { useSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { deriveAccessLevel } from "../../runtimeModeOptions";
import { type ComposerAccessControl, ComposerRunControls } from "../chat/ComposerRunControls";
import { ModelPickerSettings, type ModelPickerTraitsTarget } from "../chat/ModelPickerSettings";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { modelPickerTriggerSummary, shouldRenderTraitsControls } from "../chat/traitControls";
import { TooltipProvider } from "../ui/tooltip";

/** Hover labels wait a moment, as on the composer's row. */
const ROW_TOOLTIP_DELAY_MS = 250;

/** What the first message runs on, and what it may do. */
export interface StartRun {
  /** Every ready agent. One that isn't ready is set up above, not picked here. */
  readonly agents: ReadonlyArray<ProviderInstanceEntry>;
  readonly agent: ProviderInstanceEntry;
  readonly modelSelection: ModelSelection;
  readonly onModelSelectionChange: (selection: ModelSelection) => void;
  readonly runtimeMode: RuntimeMode;
  readonly onRuntimeModeChange: (mode: RuntimeMode) => void;
}

/** The chat composer's model and access buttons, for a thread that isn't there yet. */
export function StartRunControls({
  run,
  focusPrompt,
}: {
  readonly run: StartRun;
  readonly focusPrompt: () => void;
}) {
  const { agent, agents, modelSelection, onModelSelectionChange } = run;
  const settings = useSettings();
  const isPhone = useIsPhoneViewport();
  const providers = useMemo(() => agents.map(({ snapshot }) => snapshot), [agents]);
  const modelOptionsByInstance = useMemo(
    () => getCustomModelOptionsByInstance(settings, providers),
    [providers, settings],
  );
  const traitsTarget: ModelPickerTraitsTarget = {
    provider: agent.driverKind,
    instanceId: agent.instanceId,
    models: agent.models,
    model: modelSelection.model,
    modelOptions: modelSelection.options,
    onModelOptionsChange: (options) =>
      onModelSelectionChange(
        createModelSelection(modelSelection.instanceId, modelSelection.model, options),
      ),
  };
  const traits = shouldRenderTraitsControls(traitsTarget) ? traitsTarget : null;
  // The level the agent runs at, which can differ from the one picked when the
  // agent doesn't offer it.
  const { options, shown } = deriveAccessLevel({
    providers,
    provider: agent.driverKind,
    snapshot: agent.snapshot,
    models: agent.models,
    model: modelSelection.model,
    mode: run.runtimeMode,
  });
  const access: ComposerAccessControl = {
    value: shown,
    options,
    onChange: run.onRuntimeModeChange,
    planning: false,
  };
  return (
    <TooltipProvider delay={ROW_TOOLTIP_DELAY_MS}>
      <ProviderModelPicker
        compact={isPhone}
        activeInstanceId={agent.instanceId}
        model={modelSelection.model}
        lockedProvider={null}
        instanceEntries={agents}
        modelOptionsByInstance={modelOptionsByInstance}
        summary={modelPickerTriggerSummary(traits, false)}
        settings={
          <ModelPickerSettings traits={traits} mode={null} access={isPhone ? access : null} />
        }
        // Another model of the same agent keeps the effort, as in the chat.
        onInstanceModelChange={(instanceId, model) =>
          onModelSelectionChange(
            createModelSelection(
              instanceId,
              model,
              instanceId === modelSelection.instanceId ? modelSelection.options : undefined,
            ),
          )
        }
      />
      {/* On phones access is in the model button's panel, as in the chat. */}
      {isPhone ? null : (
        <ComposerRunControls mode={null} access={access} focusComposer={focusPrompt} />
      )}
    </TooltipProvider>
  );
}

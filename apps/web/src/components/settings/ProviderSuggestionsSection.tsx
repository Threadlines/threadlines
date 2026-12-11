import { DEFAULT_SERVER_SETTINGS } from "@threadlines/contracts";

import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { SUGGESTION_SETTINGS, type SuggestionDriverKind } from "../../lib/promptSuggestions";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

export { isSuggestionDriverKind, type SuggestionDriverKind } from "../../lib/promptSuggestions";

type SuggestionSettingKey =
  | (typeof SUGGESTION_SETTINGS)[SuggestionDriverKind]
  | "codexMeteredSuggestions"
  | "opencodeMeteredSuggestions";

type SuggestionPlaceId = `providers.${SuggestionSettingKey}`;

interface ProviderSuggestionConfig {
  readonly settingKey: SuggestionSettingKey;
  readonly place: SuggestionPlaceId;
  readonly label: string;
  readonly providerName: string;
  readonly description: string;
}

type SuggestionRow = SuggestionDriverKind | "codexMetered" | "opencodeMetered";
const PROVIDER_SUGGESTION_CONFIG: Record<SuggestionRow, ProviderSuggestionConfig> = {
  claudeAgent: {
    settingKey: SUGGESTION_SETTINGS.claudeAgent,
    place: "providers.claudeSuggestions",
    label: "Claude suggestions",
    providerName: "Claude",
    description:
      "After a reply to your message, Claude suggests what you might send next (the gray text you can take with Tab). Stays on until a usage limit is reached.",
  },
  codex: {
    settingKey: SUGGESTION_SETTINGS.codex,
    place: "providers.codexSuggestions",
    label: "Codex suggestions",
    providerName: "Codex",
    description:
      "Use one extra request per reply to suggest your next message on personal ChatGPT plans.",
  },
  antigravity: {
    settingKey: SUGGESTION_SETTINGS.antigravity,
    place: "providers.antigravitySuggestions",
    label: "Antigravity suggestions",
    providerName: "Antigravity",
    description:
      "After a reply to your message, Antigravity suggests what you might send next (the gray text you can take with Tab) using a fast Gemini model. Paused when that model's quota is reached.",
  },
  pi: {
    settingKey: SUGGESTION_SETTINGS.pi,
    place: "providers.piSuggestions",
    label: "Pi suggestions",
    providerName: "Pi",
    description:
      "Pi uses the current model for one extra request per reply. Your provider may charge for it.",
  },
  muse: {
    settingKey: SUGGESTION_SETTINGS.muse,
    place: "providers.museSuggestions",
    label: "Muse suggestions",
    providerName: "Muse",
    description:
      "Muse uses an experimental model request to pick a suggested next step. This can count toward your usage.",
  },
  fx: {
    settingKey: SUGGESTION_SETTINGS.fx,
    place: "providers.fxSuggestions",
    label: "fx suggestions",
    providerName: "fx",
    description: "Show suggested next messages from fx. Turn this on before starting a session.",
  },
  acpRegistry: {
    settingKey: SUGGESTION_SETTINGS.acpRegistry,
    place: "providers.acpRegistrySuggestions",
    label: "Community agent suggestions",
    providerName: "Community agent",
    description:
      "Show suggestions from community agents that support them. Turn this on before starting a session.",
  },
  codexMetered: {
    settingKey: "codexMeteredSuggestions",
    place: "providers.codexMeteredSuggestions",
    label: "Allow metered requests for Codex",
    providerName: "Metered Codex",
    description:
      "Allow extra requests on workspaces, API keys, gateways and unrecognized plans. Charges may apply.",
  },
  opencodeMetered: {
    settingKey: "opencodeMeteredSuggestions",
    place: "providers.opencodeMeteredSuggestions",
    label: "Allow metered requests for OpenCode",
    providerName: "Metered OpenCode",
    description: "Allow extra requests on other OpenCode models. Charges may apply.",
  },
  opencode: {
    settingKey: SUGGESTION_SETTINGS.opencode,
    place: "providers.opencodeSuggestions",
    label: "OpenCode suggestions",
    providerName: "OpenCode",
    description:
      "Use one extra request per reply to suggest your next message on OpenCode Go and free Zen models.",
  },
};

export const SUGGESTIONS_SECTION_PLACE = { place: "providers.suggestions" } as const;

export const SUGGESTION_PLACE_DRIVER: Readonly<Record<SuggestionPlaceId, SuggestionDriverKind>> = {
  "providers.claudeSuggestions": "claudeAgent",
  "providers.codexSuggestions": "codex",
  "providers.antigravitySuggestions": "antigravity",
  "providers.piSuggestions": "pi",
  "providers.museSuggestions": "muse",
  "providers.fxSuggestions": "fx",
  "providers.acpRegistrySuggestions": "acpRegistry",
  "providers.codexMeteredSuggestions": "codex",
  "providers.opencodeMeteredSuggestions": "opencode",
  "providers.opencodeSuggestions": "opencode",
};

export function ProviderSuggestionsRow({ driverKind }: { readonly driverKind: SuggestionRow }) {
  const config = PROVIDER_SUGGESTION_CONFIG[driverKind];
  const on = useSettings((settings) => settings[config.settingKey]);
  const defaultOn = DEFAULT_SERVER_SETTINGS[config.settingKey];
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place={config.place}
      description={config.description}
      resetAction={
        on === defaultOn ? null : (
          <SettingResetButton
            label={config.label}
            onClick={() => updateSettings({ [config.settingKey]: defaultOn })}
          />
        )
      }
      control={
        <Switch
          checked={on}
          onCheckedChange={(checked) => updateSettings({ [config.settingKey]: Boolean(checked) })}
          aria-label={config.label}
        />
      }
    />
  );
}

/**
 * Next-message suggestions toggle drawn at the top of a provider's
 * Configuration tab on Settings › Providers. Shared across accounts of the
 * same provider; notes that scope when more than one account exists.
 */
export function ProviderConfigurationSuggestionsSection(props: {
  readonly driverKind: SuggestionDriverKind;
  readonly sharedAcrossAccounts?: boolean;
  readonly includePlaceAnchor?: boolean;
}) {
  const { driverKind } = props;
  return (
    <div>
      <ConfigurationSuggestionRow {...props} />
      {driverKind === "codex" || driverKind === "opencode" ? (
        <ConfigurationSuggestionRow
          {...props}
          driverKind={driverKind === "codex" ? "codexMetered" : "opencodeMetered"}
        />
      ) : null}
    </div>
  );
}

function ConfigurationSuggestionRow({
  driverKind,
  sharedAcrossAccounts = false,
  includePlaceAnchor = true,
}: {
  readonly driverKind: SuggestionRow;
  readonly sharedAcrossAccounts?: boolean;
  readonly includePlaceAnchor?: boolean;
}) {
  const config = PROVIDER_SUGGESTION_CONFIG[driverKind];
  const on = useSettings((settings) => settings[config.settingKey]);
  const defaultOn = DEFAULT_SERVER_SETTINGS[config.settingKey];
  const { updateSettings } = useUpdateSettings();
  const metered = driverKind === "codexMetered" || driverKind === "opencodeMetered";
  const description =
    sharedAcrossAccounts && driverKind !== "acpRegistry" && !metered
      ? `${config.description} Applies to all ${config.providerName} accounts.`
      : config.description;

  return (
    <section className="px-3.5 py-3.5" data-place={includePlaceAnchor ? config.place : undefined}>
      <div
        className="flex min-w-0 items-start justify-between gap-4"
        data-place={includePlaceAnchor && !metered ? SUGGESTIONS_SECTION_PLACE.place : undefined}
      >
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-[13px] font-medium text-foreground">
            {metered ? "Allow metered suggestions" : "Suggestions"}
          </h4>
          <p className="text-[12.5px] text-muted-foreground">{description}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {on === defaultOn ? null : (
            <SettingResetButton
              label={config.label}
              onClick={() => updateSettings({ [config.settingKey]: defaultOn })}
            />
          )}
          <Switch
            checked={on}
            onCheckedChange={(checked) => updateSettings({ [config.settingKey]: Boolean(checked) })}
            aria-label={config.label}
          />
        </div>
      </div>
    </section>
  );
}

"use client";

import {
  AlertCircleIcon,
  ChevronDownIcon,
  PipetteIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  type AntigravityAuthMethod,
  ACP_REGISTRY_DRIVER_KIND,
  isProviderDriverKind,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@threadlines/contracts";

import {
  ANTIGRAVITY_KEY_ENV_NAMES,
  antigravityAuthMethodInfo,
  readAntigravitySignInSetup,
} from "@threadlines/shared/antigravitySignIn";
import {
  ANTIGRAVITY_DRIVER_KIND,
  BROWSER_SIGN_IN_DRIVERS,
  browserSignInLabel,
  buildClaudeAuthLoginCommand,
  buildCodexLoginCommand,
  buildFxLoginCommand,
  buildMuseLoginCommand,
  buildOpenCodeLoginCommand,
  buildPiLoginCommand,
  CLAUDE_CREDENTIAL_OVERRIDE_ENV_NAMES,
  CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV,
} from "@threadlines/shared/providerAuthCommands";

import { ProviderApiKeyBillingSwitch } from "./ProviderApiKeyBilling";
import { ProviderDataSharingSwitch } from "./ProviderDataSharing";
import { ProviderWorkspaceSwitch } from "./ProviderWorkspaceSwitch";
import { currentWorkspaceName } from "./providerWorkspaces.logic";
import { LinkifiedText } from "../../lib/linkifiedText";
import { cn } from "../../lib/utils";
import {
  compactUsageMeters,
  deriveProviderAccountUsagePresentationForProvider,
  type ProviderAccountUsagePresentation,
  usageMeterColor,
} from "../../lib/providerUsage";
import {
  formatProviderInstanceName,
  normalizeProviderAccentColor,
  PROVIDER_ACCENT_SWATCHES,
  resolveInstanceDisplayName,
} from "../../providerInstances";
import { AddProviderAccountForm } from "./AddProviderAccountForm";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  ProviderModelProviderRow,
  ProviderSecurityNoticeRow,
  providerRunsOnText,
} from "./ProviderAccountNotes";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { DraftInput } from "../ui/draft-input";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger, TooltipWrapper } from "../ui/tooltip";
import { AntigravitySignInMethods } from "./AntigravitySignInMethods";
import { ProviderConnectFlow } from "./ProviderConnectFlow";
import { isRetiredProviderDriver } from "../../retiredProviders";
import type { DriverOption } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  ProviderSettingsFields,
  readProviderConfigString,
  type ProviderSettingsFieldModel,
} from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderUsageSignIn } from "../chat/providerSignIn";
import { ProviderUsageDashboard } from "../ProviderUsageDashboard";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import {
  firstSentenceOf,
  getProviderVersionAdvisoryPresentation,
  getProviderSummary,
  getProviderVersionLabel,
} from "./providerStatus";
import { deriveProviderInstallView } from "./providerInstall";
import { CommunityAgentAbout, CommunityAgentAccount } from "./CommunityAgentAccount";
import { ProviderInstallAction, startProviderInstall } from "./ProviderInstallAction";
import { ProviderSignInAction } from "./ProviderSignInAction";
import { AgentRow, AgentUpdateTag, type AgentRowTone } from "./AgentRow";
import {
  isSuggestionDriverKind,
  ProviderConfigurationSuggestionsSection,
} from "./ProviderSuggestionsSection";
import {
  agentDetectionLabel,
  agentInstallFailure,
  agentStatusLine,
  deriveAgentStatus,
  offAgentAction,
} from "./agentStatus";
import { ProviderUpdatePopover } from "./ProviderUpdatePopover";
import { ProviderConfigurationClaudeSection } from "./ProviderClaudeSection";
import { useSignInEndsWarning } from "../../hooks/useSignInEndsWarning";
import { signInEndsShortText } from "../../lib/signInEnds";
import { signInMethodNeeds, signInNextStep } from "./useSignInNextStep";
import type { ProviderUpdateControls } from "./useProviderUpdateRunner";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");
const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");
const MUSE_DRIVER_KIND = ProviderDriverKind.make("muse");
const PI_DRIVER_KIND = ProviderDriverKind.make("pi");
const RUNTIME_PROVIDER_CONFIG_FIELD_KEYS = new Set([
  "binaryPath",
  "launchArgs",
  "serverUrl",
  "serverPassword",
  "apiEndpoint",
]);

let environmentVariableDraftId = 0;
const nextEnvironmentVariableDraftId = () => `provider-env-${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  index: number,
): EnvironmentDraftRow {
  return {
    id: `${index}:${variable.name}`,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

/**
 * Read a string[] at `key` from the opaque config blob, filtering out
 * non-string entries. Used for `customModels`, which is always typed as
 * `string[]` by the concrete driver schemas but arrives here as
 * `Schema.Unknown`.
 */
function readConfigStringArray(config: unknown, key: string): ReadonlyArray<string> {
  if (config === null || typeof config !== "object") return [];
  const value = (config as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Set `key` to an arbitrary value on the opaque config blob. Unlike
 * provider settings field updates, does not drop empty-looking values — the
 * caller is responsible for deciding whether an empty array / empty
 * object should be stored explicitly (e.g. `customModels: []` is a
 * meaningful "user cleared their custom list" state distinct from
 * "driver default").
 */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

function nextConfigBlobWithOptionalStringArray(
  config: unknown,
  key: string,
  value: ReadonlyArray<string>,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  if (value.length > 0) {
    base[key] = [...value];
  } else {
    delete base[key];
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<string>;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    (input.liveModels ?? [])
      .filter((model) => model.isCustom)
      .map((model) => [model.slug, model] as const),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  // A model the provider now lists itself (Codex's own config model, say) is
  // shown once, as the provider's: the user's entry of the same id is spent.
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  const customModels = input.customModels
    .filter((slug) => !serverSlugs.has(slug))
    .map(
      (slug) =>
        liveCustomModelsBySlug.get(slug) ?? {
          slug,
          name: slug,
          isCustom: true,
          capabilities: null,
        },
    );
  return [...serverModels, ...customModels];
}

export function preferClaudeNormalSignInEnvironment(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const credentialNames = new Set<string>([
    CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV,
    ...CLAUDE_CREDENTIAL_OVERRIDE_ENV_NAMES,
  ]);
  const nextEnvironment = environment.filter((variable) => !credentialNames.has(variable.name));
  for (const name of credentialNames) {
    nextEnvironment.push({
      name,
      value: "",
      sensitive: false,
      valueRedacted: false,
    });
  }
  return nextEnvironment;
}

/**
 * Whether an instance still holds a Claude token an older Threadlines saved.
 * A current server drops one when it loads its settings, so only an older
 * computer (a linked one not yet updated) still reports it.
 */
export function hasSavedClaudeToken(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return environment.some(
    (variable) =>
      variable.name === CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV &&
      (variable.valueRedacted === true || variable.value.trim().length > 0),
  );
}

/** The environment with a saved Claude token swapped for the empty mask, so Claude uses its own sign-in. */
export function withoutSavedClaudeToken(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  return [
    ...environment.filter((variable) => variable.name !== CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV),
    { name: CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV, value: "", sensitive: false, valueRedacted: false },
  ];
}

export function hasClaudeCredentialOverrideEnvironment(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return environment.some(
    (variable) =>
      CLAUDE_CREDENTIAL_OVERRIDE_ENV_NAMES.includes(
        variable.name as (typeof CLAUDE_CREDENTIAL_OVERRIDE_ENV_NAMES)[number],
      ) &&
      (variable.valueRedacted === true || variable.value.trim().length > 0),
  );
}

function ProviderAuthEmail(props: {
  readonly email: string | undefined;
  readonly prefix?: string;
  readonly separator?: boolean;
}) {
  const trimmed = props.email?.trim();
  if (!trimmed) return null;

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {props.separator ? <span aria-hidden>·</span> : null}
      {props.prefix ? <span className="text-muted-foreground">{props.prefix}</span> : null}
      <RedactedSensitiveText
        value={trimmed}
        ariaLabel="Toggle account email visibility"
        revealTooltip="Click to reveal email"
        hideTooltip="Click to hide email"
      />
    </span>
  );
}

function ProviderAccentColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState(props.value ?? "");
  const [isEditing, setIsEditing] = useState(false);
  const draftColor = normalizeProviderAccentColor(draft);

  useEffect(() => {
    if (isEditing) return;
    setDraft(props.value ?? "");
  }, [isEditing, props.value]);

  const commitDraft = () => {
    setIsEditing(false);
    props.onCommit(draftColor ?? "");
  };

  const commitSwatch = (swatch: string) => {
    setIsEditing(false);
    setDraft(swatch);
    props.onCommit(swatch);
  };

  return (
    <div className="grid gap-2">
      <span className="text-xs font-medium text-foreground">Accent color</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="relative inline-flex size-7 shrink-0">
                <input
                  type="color"
                  value={draftColor ?? PROVIDER_ACCENT_SWATCHES[0]}
                  onFocus={() => setIsEditing(true)}
                  onInput={(event) => {
                    setIsEditing(true);
                    setDraft(event.currentTarget.value);
                  }}
                  onChange={(event) => {
                    setIsEditing(true);
                    setDraft(event.currentTarget.value);
                  }}
                  onBlur={commitDraft}
                  aria-label={`Pick custom accent color for ${props.displayName}`}
                  className="absolute inset-0 z-10 size-7 cursor-pointer rounded-full opacity-0"
                />
                <span
                  className={cn(
                    "pointer-events-none absolute inset-0 rounded-full border border-black/10 shadow-inner dark:border-white/20",
                    draftColor &&
                      !PROVIDER_ACCENT_SWATCHES.includes(
                        draftColor as (typeof PROVIDER_ACCENT_SWATCHES)[number],
                      ) &&
                      "ring-2 ring-ring ring-offset-1 ring-offset-background",
                  )}
                  style={{ backgroundColor: draftColor ?? PROVIDER_ACCENT_SWATCHES[0] }}
                  aria-hidden
                />
                <span className="pointer-events-none absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full border border-background bg-background/95 text-foreground shadow-sm">
                  <PipetteIcon className="size-2.5" aria-hidden />
                </span>
              </span>
            }
          />
          <TooltipPopup side="top">Pick custom accent color</TooltipPopup>
        </Tooltip>
        <div className="flex flex-wrap gap-1.5">
          {PROVIDER_ACCENT_SWATCHES.map((swatch) => {
            const selected = draftColor?.toLowerCase() === swatch;
            return (
              <button
                key={swatch}
                type="button"
                className={cn(
                  "size-7 cursor-pointer rounded-full border transition",
                  selected
                    ? "border-foreground ring-2 ring-ring ring-offset-1 ring-offset-background"
                    : "border-black/10 hover:border-foreground/40 dark:border-white/20 dark:hover:border-white/50",
                )}
                style={{ backgroundColor: swatch }}
                onClick={() => commitSwatch(swatch)}
                aria-label={`Use ${swatch} accent`}
              />
            );
          })}
        </div>
        {draftColor ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => {
              setIsEditing(false);
              setDraft("");
              props.onCommit("");
            }}
          >
            Clear
          </Button>
        ) : null}
      </div>
      <span className="text-xs text-muted-foreground">
        Used to distinguish this instance in picker rails and model lists.
      </span>
    </div>
  );
}

function ProviderEnvironmentEditor(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly reservedNames?: ReadonlySet<string> | undefined;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
}) {
  const editableEnvironment = useMemo(
    () =>
      props.reservedNames
        ? props.environment.filter((variable) => !props.reservedNames?.has(variable.name))
        : props.environment,
    [props.environment, props.reservedNames],
  );
  const [rows, setRows] = useState<ReadonlyArray<EnvironmentDraftRow>>(() =>
    editableEnvironment.map(makeEnvironmentDraftRow),
  );

  useEffect(() => {
    setRows(editableEnvironment.map(makeEnvironmentDraftRow));
  }, [editableEnvironment]);

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      const name = row.name.trim();
      if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) {
        if (
          name.length > 0 ||
          row.value.length > 0 ||
          row.sensitive !== true ||
          row.valueRedacted !== undefined
        ) {
          return;
        }
        continue;
      }
      const { id: _id, ...rest } = row;
      published.push({ ...rest, name });
    }
    const reserved = props.reservedNames
      ? props.environment.filter((variable) => props.reservedNames?.has(variable.name))
      : [];
    props.onChange([...reserved, ...published]);
  };

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) => {
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    setRows(nextRows);
    publishRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    setRows(nextRows);
    publishRows(nextRows);
  };

  const addVariable = () =>
    setRows([
      ...rows,
      {
        id: nextEnvironmentVariableDraftId(),
        name: "",
        value: "",
        sensitive: true,
      },
    ]);

  return (
    <div className="grid gap-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-semibold text-foreground">Environment variables</p>
          <p className="text-xs text-muted-foreground">
            Process environment for provider-specific tokens, gateways, and debugging.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={addVariable}
        >
          <PlusIcon className="size-3" />
          Add
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">No environment variables configured.</p>
      ) : (
        <div className="grid gap-2">
          {rows.map((variable, index) => (
            <div
              key={variable.id}
              className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto_auto] sm:items-center"
            >
              <DraftInput
                value={variable.name}
                onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                placeholder="VARIABLE_NAME"
                spellCheck={false}
                aria-label={`Environment variable name ${index + 1}`}
              />
              <DraftInput
                value={variable.valueRedacted ? "" : variable.value}
                onCommit={(value) => updateVariable(variable.id, { value })}
                type={variable.sensitive ? "password" : undefined}
                autoComplete="off"
                placeholder={
                  variable.valueRedacted ? "Stored secret - enter a new value to replace" : "Value"
                }
                spellCheck={false}
                aria-label={`Environment variable value ${index + 1}`}
              />
              <label className="inline-flex h-8 items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={variable.sensitive}
                  onCheckedChange={(checked) => {
                    const sensitive = checked === true;
                    updateVariable(variable.id, {
                      sensitive,
                      ...(sensitive && variable.valueRedacted === undefined
                        ? {}
                        : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                    });
                  }}
                />
                Sensitive
              </label>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-8 justify-self-start text-muted-foreground hover:text-destructive sm:justify-self-end"
                onClick={() => removeVariable(variable.id)}
                aria-label={`Remove environment variable ${variable.name || index + 1}`}
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function providerAuthBadge(input: ServerProvider["auth"] | undefined): {
  readonly label: string;
  readonly variant: "success" | "warning" | "secondary";
} {
  const chatStatus = input?.capabilities?.chat?.status;
  if (chatStatus === "verified") {
    return { label: "Authenticated", variant: "success" };
  }
  if (chatStatus === "configured") {
    return { label: "Credential configured", variant: "secondary" };
  }
  if (chatStatus === "unavailable") {
    return { label: "Needs sign in", variant: "warning" };
  }
  switch (input?.status) {
    case "authenticated":
      return { label: "Authenticated", variant: "success" };
    case "unauthenticated":
      return { label: "Needs sign in", variant: "warning" };
    default:
      // Running on a gateway from its own config, it has no sign-in to check.
      return input?.modelProvider
        ? { label: "No sign-in needed", variant: "secondary" }
        : { label: "Checking", variant: "secondary" };
  }
}

export function claudeAuthCapabilityBadge(
  capability: NonNullable<ServerProvider["auth"]["capabilities"]>["chat"] | undefined,
  kind: "chat" | "usage",
): {
  readonly label: string;
  readonly variant: "success" | "warning" | "secondary";
} | null {
  if (!capability) return null;
  const prefix = kind === "chat" ? "Chat" : "Usage";
  switch (capability.status) {
    case "verified":
      return { label: `${prefix} verified`, variant: "success" };
    case "configured":
      return { label: `${prefix} configured`, variant: "secondary" };
    case "unavailable":
      // Only a confirmed sign-out is the user's to fix. The rest clear up on
      // a later check, so they do not get the warning color.
      if (capability.reason === "signed_out") {
        return { label: `${prefix} signed out`, variant: "warning" };
      }
      if (capability.reason === "rate_limited" || capability.reason === "unreachable") {
        return { label: `${prefix} check paused`, variant: "secondary" };
      }
      return { label: `${prefix} unavailable`, variant: "warning" };
    case "unknown":
      return { label: `${prefix} checking`, variant: "secondary" };
  }
}

interface SignInFlowCopy {
  readonly description: string;
  readonly runningHint: string;
  readonly again: string;
}

/** How the Account tab words Antigravity's sign-in or check, per method. */
const ANTIGRAVITY_FLOW_COPY: Record<AntigravityAuthMethod, SignInFlowCopy> = {
  "oauth-personal": {
    description: "Signs in with your Google account.",
    runningHint: "Finish signing in on Google's page in your browser.",
    again: "Sign in again",
  },
  "oauth-business": {
    description: "Signs in with your work Google account.",
    runningHint: "Finish signing in on Google's page in your browser.",
    again: "Sign in again",
  },
  "gemini-api-key": {
    description: "Asks Google whether it accepts the key. The check is free.",
    runningHint: "Checking the key with Google…",
    again: "Check again",
  },
  "agent-platform": {
    description:
      "Checks the project and the Google Cloud sign-in. Your first request is the real test.",
    runningHint: "Checking…",
    again: "Check again",
  },
};

/** The sign-in wording of an agent with a method choice; `null` for the rest. */
function signInFlowCopy(
  driverKind: ProviderDriverKind | null,
  instance: ProviderInstanceConfig,
): SignInFlowCopy | null {
  switch (driverKind) {
    case ANTIGRAVITY_DRIVER_KIND:
      return ANTIGRAVITY_FLOW_COPY[readAntigravitySignInSetup(instance).method];
    default:
      return null;
  }
}

/**
 * The Sign out a browser sign-in offers, in its own words, or `null` where
 * there is none (for example, Antigravity's key methods).
 */
function browserSignOutCopy(
  driverKind: ProviderDriverKind | null,
  instance: ProviderInstanceConfig,
): { readonly command: string; readonly description: string } | null {
  switch (driverKind) {
    case ANTIGRAVITY_DRIVER_KIND:
      return antigravityAuthMethodInfo(readAntigravitySignInSetup(instance).method).browser
        ? {
            command: "Sign out of Google",
            description: "Ends this Google sign-in for Antigravity on this computer.",
          }
        : null;
    case MUSE_DRIVER_KIND:
      return {
        command: "Sign out of Muse Code",
        description: "Clears the saved Muse Code account or API key on this computer.",
      };
    case CURSOR_DRIVER_KIND:
      return {
        command: "Sign out of Grok Build",
        description: "Ends this Grok Build sign-in on this computer.",
      };
    default:
      return null;
  }
}

function ProviderAccountSignInSection(props: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind | null;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly hasExpandedProblemAlert: boolean;
  readonly liveProvider: ServerProvider | undefined;
  readonly terminalLoginCommand: string;
  readonly idPrefix: string;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onEnvironmentChange: (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => void;
  readonly signInHandoffActive?: boolean;
  readonly instance: ProviderInstanceConfig;
  /** Saves the instance and resolves once the server stored it (Antigravity's method). */
  readonly onSaveInstance?: ((next: ProviderInstanceConfig) => Promise<void>) | undefined;
}) {
  const authBadge = providerAuthBadge(props.liveProvider?.auth);
  const needsSignIn = authBadge.variant === "warning";
  // Ready on a gateway with no account: signing in is a first sign-in, not a repeat.
  const notSignedInOnGateway =
    props.liveProvider?.auth.modelProvider !== undefined &&
    props.liveProvider.auth.status !== "authenticated";
  // A saved sign-in close to its end: Sign in again becomes the main action.
  const signInEndsWarning = useSignInEndsWarning(props.liveProvider);
  // Antigravity's and Grok's sign-in follow their method: a browser sign-in,
  // or a check of a key (or a Google Cloud project).
  const methodStep = signInNextStep({
    driverKind: props.driverKind,
    instance: props.instance,
    snapshot: props.liveProvider,
  });
  const methodCopy = signInFlowCopy(props.driverKind, props.instance);
  const isClaude = props.driverKind === CLAUDE_DRIVER_KIND;
  // Pi and OpenCode ask which provider to connect in the sign-in panel, with
  // their own terminal sign-in as a fallback for local installs.
  const isPi = props.driverKind === PI_DRIVER_KIND;
  const isOpenCode = props.driverKind === OPENCODE_DRIVER_KIND;
  const hasExternalOpenCodeServer =
    isOpenCode && readProviderConfigString(props.instance.config, "serverUrl").trim().length > 0;
  // Antigravity and Grok sign in through a page, inside the agent: no
  // terminal. Where they can sign out, `signOut` says so.
  const browserSignIn =
    props.driverKind !== null && BROWSER_SIGN_IN_DRIVERS.has(String(props.driverKind));
  const isMuse = props.driverKind === MUSE_DRIVER_KIND;
  const signOut =
    browserSignIn || isMuse ? browserSignOutCopy(props.driverKind, props.instance) : null;
  const hasClaudeCredentialOverride =
    isClaude && hasClaudeCredentialOverrideEnvironment(props.environment);
  const hasLegacyClaudeToken = isClaude && hasSavedClaudeToken(props.environment);
  const claudeCapabilityBadges = isClaude
    ? (["chat", "usage"] as const).flatMap((kind) => {
        const capability = props.liveProvider?.auth.capabilities?.[kind];
        if (!capability) return [];
        const presentation = claudeAuthCapabilityBadge(capability, kind);
        return presentation ? [{ kind, capability, presentation }] : [];
      })
    : [];

  return (
    <ProviderConfigurationSection
      title="Account & Sign-in"
      description="Shows whether this provider is ready and signs it back in without leaving settings."
    >
      <div className="grid gap-4">
        {props.onSaveInstance && props.driverKind === ANTIGRAVITY_DRIVER_KIND ? (
          <AntigravitySignInMethods
            instanceId={props.instanceId}
            instance={props.instance}
            idPrefix={props.idPrefix}
            onSave={props.onSaveInstance}
          />
        ) : null}
        {props.enabled && props.liveProvider?.availability === "unavailable" ? (
          // The driver could not initialize; the full reason sits above the tabs.
          <p className="text-xs text-muted-foreground">
            Fix the problem above first, then sign in here.
          </p>
        ) : props.liveProvider?.enabled === false ? (
          // Turned off: the server has not looked at it, so there is no
          // sign-in state to show or run yet.
          <p className="text-xs text-muted-foreground">Turn {props.displayName} on to sign in.</p>
        ) : props.liveProvider?.installed === false ? (
          // Nothing to sign in to yet: the row's Install comes first.
          <p className="text-xs text-muted-foreground">
            Install {props.displayName} first, then sign in here.
          </p>
        ) : props.liveProvider?.runnable === false ? (
          // A sign-in would fail the same way the check did: reinstall or fix it first.
          <div className="grid gap-1 text-xs text-muted-foreground">
            <p>
              {props.hasExpandedProblemAlert
                ? `Signing in won't work until ${props.displayName} can start.`
                : `Signing in won't work until ${props.displayName} can start. Reinstall it first.`}
            </p>
            {!props.hasExpandedProblemAlert && props.liveProvider.message ? (
              <p>{props.liveProvider.message}</p>
            ) : null}
          </div>
        ) : methodStep?.kind === "settings" && needsSignIn ? (
          // Only a field above can fix it: no button that would just fail.
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
            <Badge variant={authBadge.variant} size="sm">
              {authBadge.label}
            </Badge>
            {(methodStep.hint ?? props.liveProvider?.message) ? (
              <span className="min-w-0 text-muted-foreground">
                {methodStep.hint ?? props.liveProvider?.message}
              </span>
            ) : null}
          </div>
        ) : (
          <ProviderConnectFlow
            instanceId={props.instanceId}
            flow="login"
            displayName={props.displayName}
            actionLabel={
              methodStep && methodCopy
                ? needsSignIn
                  ? methodStep.label
                  : methodCopy.again
                : needsSignIn || notSignedInOnGateway
                  ? "Sign in"
                  : "Sign in again"
            }
            command={props.terminalLoginCommand}
            autoShowTerminal={props.signInHandoffActive ?? false}
            surface={browserSignIn || isMuse || isPi || isOpenCode ? "browser" : "terminal"}
            acceptsRedirect={!isPi && !isMuse}
            terminalFallback={
              isPi
                ? {
                    hint: "Then type /login and pick a provider.",
                    runningHint:
                      "Type /login in the terminal below and pick a provider. When you're signed in, type /quit.",
                  }
                : isOpenCode && !hasExternalOpenCodeServer
                  ? {
                      hint: "Or connect in OpenCode's own terminal prompt.",
                      runningHint:
                        "Pick a provider in the terminal below, then finish any step it opens in your browser.",
                    }
                  : undefined
            }
            runningHint={methodCopy ? methodCopy.runningHint : undefined}
            buttonVariant={needsSignIn || signInEndsWarning ? "default" : "ghost"}
            description={
              isClaude
                ? "Signing in covers both chat and usage."
                : isPi
                  ? "Connects a model provider to Pi, such as your ChatGPT plan or an API key."
                  : isOpenCode
                    ? "Connects a model provider, such as an OpenCode Go plan or your ChatGPT account, to OpenCode."
                    : methodCopy
                      ? methodCopy.description
                      : undefined
            }
            statusRow={
              <>
                <Badge variant={authBadge.variant} size="sm">
                  {authBadge.label}
                </Badge>
                {claudeCapabilityBadges.map(({ kind, capability, presentation }) => (
                  <Badge
                    key={kind}
                    variant={presentation.variant}
                    size="sm"
                    title={capability.detail}
                  >
                    {presentation.label}
                  </Badge>
                ))}
                {signInEndsWarning ? (
                  <Badge variant="warning" size="sm">
                    {signInEndsShortText(signInEndsWarning)}
                  </Badge>
                ) : null}
              </>
            }
          />
        )}

        {props.liveProvider?.enabled !== false && props.liveProvider ? (
          <ProviderSecurityNoticeRow provider={props.liveProvider} />
        ) : null}

        {props.liveProvider?.enabled !== false && props.liveProvider ? (
          <ProviderWorkspaceSwitch
            instanceId={props.instanceId}
            displayName={props.displayName}
            provider={props.liveProvider}
          />
        ) : null}

        {props.liveProvider?.enabled !== false && props.liveProvider ? (
          <ProviderModelProviderRow displayName={props.displayName} provider={props.liveProvider} />
        ) : null}

        {signOut && props.liveProvider?.auth.status === "authenticated" ? (
          <ProviderConnectFlow
            instanceId={props.instanceId}
            flow="logout"
            displayName={props.displayName}
            actionLabel="Sign out"
            command={signOut.command}
            surface="browser"
            buttonVariant="ghost"
            runningHint="Signing out…"
            description={signOut.description}
          />
        ) : null}

        {props.driverKind === MUSE_DRIVER_KIND && props.onSaveInstance ? (
          <ProviderApiKeyBillingSwitch
            instance={props.instance}
            usingApiKey={props.liveProvider?.auth.type === "apiKey"}
            onSave={props.onSaveInstance}
          />
        ) : null}

        {props.liveProvider?.dataSharing && props.liveProvider.enabled ? (
          <ProviderDataSharingSwitch provider={props.liveProvider} />
        ) : null}

        {hasLegacyClaudeToken ? (
          <div className="rounded-md border border-warning/35 bg-warning/8 px-3 py-2 text-xs leading-5 text-warning">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium">Saved Claude token</p>
                <p className="mt-0.5 text-warning/85">
                  This computer runs an older Threadlines that chats on a saved Claude token. Remove
                  it to use your Claude sign-in instead.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 border-warning/40 bg-warning/10 px-2 text-xs text-warning hover:bg-warning/15"
                onClick={() =>
                  props.onEnvironmentChange(withoutSavedClaudeToken(props.environment))
                }
              >
                Remove token
              </Button>
            </div>
          </div>
        ) : null}

        {hasClaudeCredentialOverride ? (
          <div className="rounded-md border border-warning/35 bg-warning/8 px-3 py-2 text-xs leading-5 text-warning">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium">Environment override active</p>
                <p className="mt-0.5 text-warning/85">
                  `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` is set for this provider. Claude
                  uses it instead of your Claude sign-in.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 border-warning/40 bg-warning/10 px-2 text-xs text-warning hover:bg-warning/15"
                onClick={() =>
                  props.onEnvironmentChange(preferClaudeNormalSignInEnvironment(props.environment))
                }
              >
                Use Claude sign-in
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </ProviderConfigurationSection>
  );
}

export type ProviderDetailsSection = "account" | "usage" | "models" | "configuration";

/** Stands in for a login command on a community agent's row: its Account tab always shows. */
const COMMUNITY_SIGN_IN_LABEL = "Sign in";

const PROVIDER_DETAILS_SECTION_LABELS: Record<ProviderDetailsSection, string> = {
  account: "Account",
  usage: "Usage",
  models: "Models",
  configuration: "Configuration",
};

function splitProviderSettingsFields(fields: ReadonlyArray<ProviderSettingsFieldModel>): {
  readonly runtimeFields: ReadonlyArray<ProviderSettingsFieldModel>;
  readonly advancedFields: ReadonlyArray<ProviderSettingsFieldModel>;
} {
  const runtimeFields: ProviderSettingsFieldModel[] = [];
  const advancedFields: ProviderSettingsFieldModel[] = [];
  for (const field of fields) {
    if (RUNTIME_PROVIDER_CONFIG_FIELD_KEYS.has(field.key)) {
      runtimeFields.push(field);
    } else {
      advancedFields.push(field);
    }
  }
  return { runtimeFields, advancedFields };
}

function ProviderDetailsNav(props: {
  readonly sections: ReadonlyArray<ProviderDetailsSection>;
  readonly activeSection: ProviderDetailsSection;
  readonly onSectionChange: (section: ProviderDetailsSection) => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-4 border-b border-group-divider">
      {props.sections.map((section) => (
        <button
          key={section}
          type="button"
          className={cn(
            "relative h-8 shrink-0 cursor-pointer text-[12.5px] font-medium transition-colors",
            props.activeSection === section
              ? "text-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full after:bg-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
          onClick={() => props.onSectionChange(section)}
          aria-pressed={props.activeSection === section}
        >
          {PROVIDER_DETAILS_SECTION_LABELS[section]}
        </button>
      ))}
    </div>
  );
}

/**
 * The row's compact usage: every limit the account reports as a short stack
 * of meters (5h, Weekly, and scoped ones such as Fable), plus a reset-credit
 * button when the account has credits. The stack is a button: hovering or
 * focusing it says when each limit resets, and pressing it opens the row on
 * its Usage tab, where the full view (history, external resets) lives.
 *
 * An account with no numbers to draw says why in place of the stack. Pressing
 * that opens the row: on the Account tab when signing in is what fixes it, on
 * the Usage tab otherwise.
 */
function ProviderUsageMeter(props: {
  readonly usage: ProviderAccountUsagePresentation;
  readonly displayName: string;
  readonly onResetAccountUsage?: (() => void) | undefined;
  readonly accountUsageResetInFlight?: boolean | undefined;
  readonly onOpenUsage: () => void;
  readonly onOpenSignIn: () => void;
}) {
  const lines = compactUsageMeters(props.usage);
  const balances = props.usage.balances ?? [];
  const unlimitedSpend = props.usage.spendControl?.unlimited
    ? props.usage.spendControl
    : props.usage.extraUsage?.unlimited
      ? props.usage.extraUsage
      : undefined;
  const resetCount = props.usage.resetCredits?.availableCount ?? 0;
  const bankedCount = props.usage.resetCredits?.bankedCount ?? 0;
  const canReset = props.onResetAccountUsage !== undefined && (resetCount > 0 || bankedCount > 0);
  // A notice with no meters, balances, or uncapped spend to hang it on is said on the row itself.
  const unavailable =
    lines.length === 0 && balances.length === 0 && !unlimitedSpend ? props.usage.notice : undefined;
  if (lines.length === 0 && balances.length === 0 && !unlimitedSpend && !canReset && !unavailable) {
    return null;
  }

  const balanceTooltipRows = [
    ...balances.map((balance) => ({
      key: balance.key,
      label: balance.label,
      detail: balance.detail,
    })),
    ...(props.usage.spendControl?.unlimited
      ? [
          {
            key: "spend-control",
            label: props.usage.spendControl.label,
            detail: props.usage.spendControl.detail,
          },
        ]
      : []),
    ...(props.usage.extraUsage?.unlimited
      ? [
          {
            key: "extra-usage",
            label: props.usage.extraUsage.label,
            detail: props.usage.extraUsage.detail,
          },
        ]
      : []),
  ];
  const compactTextSummary =
    balances[0]?.shortLabel ??
    (unlimitedSpend
      ? `${unlimitedSpend.label} · ${unlimitedSpend.detail.split(" - ")[0] ?? unlimitedSpend.detail}`
      : undefined);

  return (
    <span className="flex min-w-0 items-center gap-2.5 text-[11.5px] text-muted-foreground">
      {canReset ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-6 px-1.5 text-[11.5px] font-normal text-muted-foreground hover:text-foreground"
          disabled={props.accountUsageResetInFlight === true}
          onClick={props.onResetAccountUsage}
          aria-label={
            resetCount > 0
              ? `Choose a reset credit for ${props.displayName} usage`
              : `View banked resets for ${props.displayName} usage`
          }
        >
          {props.accountUsageResetInFlight
            ? "Using reset"
            : resetCount > 0
              ? `${resetCount} ${resetCount === 1 ? "reset" : "resets"}`
              : `${bankedCount} banked`}
        </Button>
      ) : null}
      {lines.length > 0 ? (
        <TooltipWrapper
          side="top"
          tooltip={
            <span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-left">
              {balanceTooltipRows.map((row) => (
                <Fragment key={row.key}>
                  <span className="font-medium">{row.label}</span>
                  <span className="text-muted-foreground">{row.detail}</span>
                </Fragment>
              ))}
              {lines.map((line) => (
                <Fragment key={line.key}>
                  <span className="font-medium">{line.label}</span>
                  <span className="text-muted-foreground">{line.detail}</span>
                </Fragment>
              ))}
            </span>
          }
        >
          <button
            type="button"
            aria-label={`${props.usage.label}: ${lines
              .map((line) => `${line.label} ${line.detail}`)
              .join(", ")}. Show usage details`}
            className="-my-0.5 grid cursor-pointer grid-cols-[auto_3.5rem_auto] items-center gap-x-1.5 gap-y-[3px] rounded-md px-1 py-0.5 text-[11px] leading-3 transition-colors hover:bg-foreground/[0.04] focus-ring"
            onClick={props.onOpenUsage}
          >
            {lines.map((line) => {
              const meterColor = usageMeterColor(line.usedPercent, line.warning);
              return (
                <Fragment key={line.key}>
                  <span className="text-right whitespace-nowrap">{line.label}</span>
                  <span aria-hidden className="h-1 w-14 overflow-hidden rounded-full bg-muted/80">
                    <span
                      className={cn("block h-full rounded-full", !meterColor && "bg-primary-graph")}
                      style={{ width: `${line.usedPercent}%`, backgroundColor: meterColor }}
                    />
                  </span>
                  <span className="min-w-7 text-right font-mono text-foreground tabular-nums">
                    {line.usedPercent}%
                  </span>
                </Fragment>
              );
            })}
          </button>
        </TooltipWrapper>
      ) : compactTextSummary ? (
        <TooltipWrapper
          side="top"
          tooltip={
            <span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-left">
              {balanceTooltipRows.map((row) => (
                <Fragment key={row.key}>
                  <span className="font-medium">{row.label}</span>
                  <span className="text-muted-foreground">{row.detail}</span>
                </Fragment>
              ))}
            </span>
          }
        >
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 px-1.5 font-mono text-[11.5px] font-normal text-foreground tabular-nums hover:bg-foreground/[0.04]"
            onClick={props.onOpenUsage}
            aria-label={`${props.usage.label}: ${balanceTooltipRows
              .map((row) => `${row.label} ${row.detail}`)
              .join(", ")}. Show usage details`}
          >
            {compactTextSummary}
          </Button>
        </TooltipWrapper>
      ) : unavailable ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-6 px-1.5 text-[11.5px] font-normal text-muted-foreground hover:text-foreground"
          tooltip={<p className="max-w-64">{unavailable.text}</p>}
          tooltipSide="top"
          // Only a sign-out is fixed on the Account tab; the rest is explained on Usage.
          onClick={unavailable.signIn ? props.onOpenSignIn : props.onOpenUsage}
          aria-label={`${props.displayName} usage. ${unavailable.text}`}
        >
          {unavailable.signIn
            ? "Usage signed out"
            : (unavailable.shortLabel ?? "Usage unavailable")}
        </Button>
      ) : null}
    </span>
  );
}

function ProviderConfigurationSection(props: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly action?: ReactNode | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section className="border-t border-group-divider px-3.5 py-3.5">
      <div className="mb-3 flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h4 className="text-[13px] font-medium text-foreground">{props.title}</h4>
          {props.description ? (
            <p className="text-[12.5px] text-muted-foreground">{props.description}</p>
          ) : null}
        </div>
        {props.action ? <div className="shrink-0">{props.action}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

function ProviderAdvancedConfigurationSection(props: {
  readonly fields: ReadonlyArray<ProviderSettingsFieldModel>;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly reservedEnvironmentNames?: ReadonlySet<string> | undefined;
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => void;
  readonly onEnvironmentChange: (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const editableEnvironmentCount = props.reservedEnvironmentNames
    ? props.environment.filter((variable) => !props.reservedEnvironmentNames?.has(variable.name))
        .length
    : props.environment.length;
  if (props.fields.length === 0 && editableEnvironmentCount === 0) return null;

  return (
    <section className="border-t border-group-divider px-3.5 py-3">
      <Collapsible open={isOpen} onOpenChange={setIsOpen}>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-3 py-1 text-left"
          onClick={() => setIsOpen((open) => !open)}
          aria-expanded={isOpen}
        >
          <span className="min-w-0 space-y-0.5">
            <span className="block text-[13px] font-medium text-foreground">Advanced</span>
            <span className="block text-[12.5px] text-muted-foreground">
              Home paths, environment variables, and low-level provider overrides.
            </span>
          </span>
          <ChevronDownIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              isOpen && "rotate-180",
            )}
            aria-hidden
          />
        </button>
        <CollapsibleContent>
          <div className="grid gap-4 pt-3">
            {props.fields.length > 0 ? (
              <div className="grid gap-1">
                <ProviderSettingsFields
                  fields={props.fields}
                  value={props.value}
                  idPrefix={props.idPrefix}
                  variant="group"
                  onChange={props.onChange}
                />
              </div>
            ) : null}
            <ProviderEnvironmentEditor
              environment={props.environment}
              reservedNames={props.reservedEnvironmentNames}
              onChange={props.onEnvironmentChange}
            />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: DriverOption | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly isExpanded: boolean;
  /**
   * True when the user arrived via a sign-in hand-off (`?instance=`): the
   * login flow's terminal opens as soon as it is active instead of waiting
   * out the stall threshold a second time.
   */
  readonly signInHandoffActive?: boolean;
  readonly onExpandedChange: (open: boolean) => void;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => void;
  /** `onUpdate` for a step that needs the server to have the change first. */
  readonly onSaveInstance?: ((nextInstance: ProviderInstanceConfig) => Promise<void>) | undefined;
  /**
   * Turns the agent on or off through the shared enablement path. Resolves
   * once the server stored it, so "Install" on a turned-off agent can wait
   * for the server to offer the install.
   */
  readonly onEnabledChange: (enabled: boolean) => Promise<void>;
  /**
   * Pass `undefined` to hide Delete. Built-in default instance slots use
   * `undefined`: they can't be deleted without losing the slot. Explicit
   * `| undefined` accommodates `exactOptionalPropertyTypes: true`.
   */
  readonly onDelete?: (() => void) | undefined;
  /** Restores a built-in slot's settings; absent when nothing differs from defaults. */
  readonly onResetDefaults?: (() => void) | undefined;
  /** "this Mac", "this PC" or "this computer", for detection copy. */
  readonly computerLabel: string;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly updateControls: ProviderUpdateControls;
  readonly onResetAccountUsage?: (() => void) | undefined;
  readonly accountUsageResetInFlight?: boolean | undefined;
  /**
   * For agents that can hold extra accounts: the footer offers "Add another
   * … account", which opens the form inside this row.
   */
  readonly addAccount?: ProviderAddAccountControls | undefined;
  /** Removes this extra account (the caller confirms first). Shown instead of Delete. */
  readonly onRemoveAccount?: (() => void) | undefined;
  /** What the remove button says. Default "Remove account". */
  readonly removeLabel?: string | undefined;
  /**
   * The name of the computer the agents run on, when this client is another
   * device: some sign-ins can only be finished there.
   */
  readonly remoteComputerName?: string | undefined;
  /** A just-added account: start its sign-in as soon as the row offers it. */
  readonly autoSignIn?: boolean | undefined;
  /** The auto sign-in started, or there was nothing to start. */
  readonly onAutoSignInSettled?: ((instanceId: ProviderInstanceId) => void) | undefined;
  /**
   * Turned on from elsewhere (a community agent's "Use the built-in …"):
   * install as soon as the server offers it, as the row's own Install does.
   */
  readonly autoInstall?: boolean | undefined;
  readonly onAutoInstallSettled?: ((instanceId: ProviderInstanceId) => void) | undefined;
  /**
   * A community agent Threadlines now has built in, while the built-in one
   * is off: the row says so and offers to switch.
   */
  readonly builtInReplacement?: { readonly label: string; readonly onUse: () => void } | undefined;
  /** True when the user has more than one account for this driver, so provider-wide toggles note it. */
  readonly sharedSuggestionAccounts?: boolean | undefined;
  /** Marks this row as the place-link anchor for its driver's suggestions toggle. */
  readonly suggestionPlaceAnchor?: boolean | undefined;
  /** Switches the open tab when a deep link or place arrival targets a specific tab inside this row. */
  readonly detailsSectionRequest?:
    | { readonly section: ProviderDetailsSection; readonly request: number }
    | undefined;
}

export interface ProviderAddAccountControls {
  /** The agent's own name, e.g. "Claude". */
  readonly agentName: string;
  readonly existingNames: ReadonlyArray<string>;
  readonly existingColors: ReadonlyArray<string | undefined>;
  readonly onAdded: (instanceId: ProviderInstanceId, startSignIn: boolean) => void;
  /** Changes when the header's "+" menu asks this row to show the form. */
  readonly openRequest: number;
}

/** How long a one-click Install on a turned-off agent waits for the server to offer it. */
const PENDING_INSTALL_TIMEOUT_MS = 30_000;
/** How long a just-added account waits for its row to offer sign-in. */
const AUTO_SIGN_IN_TIMEOUT_MS = 45_000;

/**
 * One configured provider instance on the Providers settings page, drawn as
 * a flat agent row that opens in place. Used for every row: built-in default
 * slots (no Delete) and user-authored custom instances.
 *
 * Behavior notes:
 *   - `liveProvider` is matched by the caller via `instanceId`; when no match
 *     is available yet the row still renders and reads "Checking…".
 *   - Turned-off rows say what the agent needs and what the server's file-only
 *     look found, with one button: "Turn on", or "Install" (turn on, then
 *     install once the server offers it).
 *   - Unknown drivers (`driverOption === undefined`) get a read-only notice
 *     instead of editable fields, so fork instances round-trip without
 *     destroying their config.
 */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  isExpanded,
  signInHandoffActive = false,
  onExpandedChange,
  onUpdate,
  onSaveInstance,
  onEnabledChange,
  onDelete,
  onResetDefaults,
  computerLabel,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onModelOrderChange,
  updateControls,
  onResetAccountUsage,
  accountUsageResetInFlight,
  addAccount,
  onRemoveAccount,
  removeLabel,
  remoteComputerName,
  autoSignIn = false,
  onAutoSignInSettled,
  autoInstall = false,
  onAutoInstallSettled,
  builtInReplacement,
  sharedSuggestionAccounts = false,
  suggestionPlaceAnchor = true,
  detailsSectionRequest,
}: ProviderInstanceCardProps) {
  const enabled = instance.enabled ?? true;
  const summary = getProviderSummary(liveProvider);
  const authEmail = liveProvider?.auth.email;
  const usageEmail = liveProvider?.auth.usageEmail;
  const usageEmailForDisplay =
    usageEmail?.trim() && usageEmail !== authEmail ? usageEmail : undefined;
  const hasAuthenticatedEmail =
    liveProvider?.auth.status === "authenticated" && Boolean(authEmail?.trim());
  const authenticatedDetail = hasAuthenticatedEmail
    ? (liveProvider?.auth.label ?? liveProvider?.auth.type ?? null)
    : null;
  // Which workspace it uses, where the sign-in has more than one.
  const workspaceName = hasAuthenticatedEmail ? currentWorkspaceName(liveProvider?.auth) : null;
  // The gateway its chats run on, where that is not the provider's own service.
  const runsOnText = providerRunsOnText(liveProvider);
  const signInEndsWarning = useSignInEndsWarning(liveProvider);
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const providerInstallView = deriveProviderInstallView(liveProvider);
  const usagePresentation = deriveProviderAccountUsagePresentationForProvider(liveProvider);
  const versionAdvisory = getProviderVersionAdvisoryPresentation(liveProvider?.versionAdvisory);
  const [detailsSection, setDetailsSection] = useState<ProviderDetailsSection>(
    detailsSectionRequest?.section ?? "account",
  );
  const [seenDetailsSectionRequest, setSeenDetailsSectionRequest] = useState(
    detailsSectionRequest?.request ?? 0,
  );
  if (
    detailsSectionRequest !== undefined &&
    detailsSectionRequest.request !== seenDetailsSectionRequest
  ) {
    setSeenDetailsSectionRequest(detailsSectionRequest.request);
    setDetailsSection(detailsSectionRequest.section);
  }
  const [pendingInstall, setPendingInstall] = useState(false);
  // Narrow `instance.driver` for callers that key on the closed
  // `ProviderDriverKind` union (e.g. `normalizeModelSlug`'s alias table). Custom
  // fork drivers pass through as `null` and those callers fall back to
  // verbatim behaviour.
  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;
  const FallbackIconComponent = driverOption?.icon;
  const agentName =
    driverOption?.label ||
    (driverKind ? PROVIDER_DISPLAY_NAMES[driverKind] : undefined) ||
    String(instance.driver);
  const isCommunityAgent = instance.driver === ACP_REGISTRY_DRIVER_KIND;
  const isDefault = String(instanceId) === String(instance.driver);
  const displayName = formatProviderInstanceName({
    agentName,
    displayName: instance.displayName,
    isDefault,
    ownsName: isCommunityAgent,
  });
  const [addingAccount, setAddingAccount] = useState(false);
  const [seenAddAccountRequest, setSeenAddAccountRequest] = useState(addAccount?.openRequest ?? 0);
  if (addAccount && addAccount.openRequest !== seenAddAccountRequest) {
    // Adjusting state while rendering: the header's "+" asked for the form.
    setSeenAddAccountRequest(addAccount.openRequest);
    setAddingAccount(true);
  }
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const agentStatus = deriveAgentStatus({
    enabled,
    driverKind: instance.driver,
    snapshot: liveProvider,
  });

  const customModels = readConfigStringArray(instance.config, "customModels");
  const fallbackModels = readConfigStringArray(instance.config, "fallbackModel");
  // Server-returned models may lag behind settings writes. Treat probe
  // models as the source for built-ins only; custom rows come directly
  // from the current instance config so add/remove reflects immediately.
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
  });
  const providerSettingsFields = useMemo(
    () => (driverOption ? deriveProviderSettingsFields(driverOption) : []),
    [driverOption],
  );
  const providerSettingsFieldGroups = useMemo(
    () => splitProviderSettingsFields(providerSettingsFields),
    [providerSettingsFields],
  );
  const community = isCommunityAgent ? liveProvider?.community : undefined;
  const terminalLoginCommand = useMemo(() => {
    // A community agent always has an Account tab: it says how the agent
    // signs in, whether or not Threadlines can run that.
    if (isCommunityAgent) return COMMUNITY_SIGN_IN_LABEL;
    if (driverKind === CODEX_DRIVER_KIND) {
      return buildCodexLoginCommand({
        binaryPath: readProviderConfigString(instance.config, "binaryPath"),
        homePath: readProviderConfigString(instance.config, "homePath"),
        shadowHomePath: readProviderConfigString(instance.config, "shadowHomePath"),
      });
    }
    if (driverKind === CLAUDE_DRIVER_KIND) {
      return buildClaudeAuthLoginCommand({
        binaryPath: readProviderConfigString(instance.config, "binaryPath"),
        homePath: readProviderConfigString(instance.config, "homePath"),
        accountFolder: readProviderConfigString(instance.config, "accountFolder"),
      });
    }
    if (driverKind === FX_DRIVER_KIND) {
      return buildFxLoginCommand({
        binaryPath: readProviderConfigString(instance.config, "binaryPath"),
      });
    }
    if (driverKind === MUSE_DRIVER_KIND) {
      return buildMuseLoginCommand({
        binaryPath: readProviderConfigString(instance.config, "binaryPath"),
      });
    }
    if (driverKind === PI_DRIVER_KIND) {
      return buildPiLoginCommand({
        binaryPath: readProviderConfigString(instance.config, "binaryPath"),
      });
    }
    if (driverKind === OPENCODE_DRIVER_KIND) {
      const serverUrl = readProviderConfigString(instance.config, "serverUrl").trim();
      return serverUrl
        ? "Sign in to OpenCode"
        : buildOpenCodeLoginCommand({
            binaryPath: readProviderConfigString(instance.config, "binaryPath"),
            accountFolder: readProviderConfigString(instance.config, "accountFolder"),
          });
    }
    if (driverKind !== null && BROWSER_SIGN_IN_DRIVERS.has(String(driverKind))) {
      return browserSignInLabel(String(driverKind));
    }
    return null;
  }, [driverKind, instance.config, isCommunityAgent]);
  // Antigravity's and Grok's next step follows the sign-in method: some can
  // only be fixed on the Account tab (a missing key or project).
  const methodRowStep = signInNextStep({ driverKind, instance, snapshot: liveProvider });
  // A community agent whose sign-in Threadlines can't run: the Account tab
  // says how the agent does it.
  const communityRowStep =
    community && community.signIn.selected === null
      ? ({ kind: "settings", label: "How to sign in" } as const)
      : null;
  // Installed but signed out: the next step belongs on the row, like Install.
  const showRowSignIn =
    enabled &&
    liveProvider?.installed === true &&
    liveProvider.auth.status === "unauthenticated" &&
    terminalLoginCommand !== null;
  // Variables the Account tab owns; the generic editor leaves them alone.
  const reservedEnvironmentNames = useMemo(
    () =>
      driverKind === CLAUDE_DRIVER_KIND
        ? new Set<string>([CLAUDE_LONG_LIVED_OAUTH_TOKEN_ENV])
        : driverKind === ANTIGRAVITY_DRIVER_KIND
          ? new Set<string>(ANTIGRAVITY_KEY_ENV_NAMES)
          : undefined,
    [driverKind],
  );

  // A one-click Install on a turned-off agent: the agent is turned on first,
  // and the install starts as soon as the server's snapshot offers it. The
  // row only says so while the server is still catching up; once it reports
  // anything else (installing, already there, nothing to install) the row
  // shows that instead, and a bounded timeout ends the wait.
  const installStartedRef = useRef(false);
  const confirmedRecipeDigest = liveProvider?.community?.confirmedRecipeDigest;
  const showPendingInstall =
    pendingInstall && (agentStatus.kind === "checking" || agentStatus.kind === "off");
  useEffect(() => {
    if (!pendingInstall || installStartedRef.current) return;
    // Any install the server offers and isn't already running: a previous
    // failed attempt shows as "failed", and the user just asked again.
    if (!providerInstallView || providerInstallView.status === "running" || driverKind === null) {
      return;
    }
    installStartedRef.current = true;
    void startProviderInstall({
      instanceId,
      driverKind,
      displayName,
      recipeDigest: confirmedRecipeDigest,
      kind: providerInstallView.kind,
    }).finally(() => {
      installStartedRef.current = false;
      setPendingInstall(false);
    });
  }, [
    confirmedRecipeDigest,
    displayName,
    driverKind,
    instanceId,
    pendingInstall,
    providerInstallView,
  ]);
  useEffect(() => {
    if (!pendingInstall) return;
    const timeout = window.setTimeout(() => setPendingInstall(false), PENDING_INSTALL_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [pendingInstall]);
  useEffect(() => {
    if (!autoInstall) return;
    setPendingInstall(true);
    onAutoInstallSettled?.(instanceId);
  }, [autoInstall, instanceId, onAutoInstallSettled]);
  // A just-added account that turns out to be signed in already (a folder
  // that held a login) has nothing to start; neither does one that never
  // gets as far as offering sign-in.
  const autoSignInMoot = autoSignIn && agentStatus.kind === "ready";
  useEffect(() => {
    if (!autoSignIn) return;
    if (autoSignInMoot) {
      onAutoSignInSettled?.(instanceId);
      return;
    }
    const timeout = window.setTimeout(
      () => onAutoSignInSettled?.(instanceId),
      AUTO_SIGN_IN_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [autoSignIn, autoSignInMoot, instanceId, onAutoSignInSettled]);

  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    onUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    onUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateCustomModels = (next: ReadonlyArray<string>) => {
    const nextConfig = nextConfigBlobWithValue(instance.config, "customModels", [...next]);
    const { config: _omit, ...rest } = instance;
    onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
  };

  const updateFallbackModels = (next: ReadonlyArray<string>) => {
    const nextConfig = nextConfigBlobWithOptionalStringArray(
      instance.config,
      "fallbackModel",
      next,
    );
    const { config: _omit, ...rest } = instance;
    onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const iconNode = driverKind ? (
    <ProviderInstanceIcon
      account={{
        instanceId,
        driverKind,
        // The name the rest of the app knows it by, also when it was given none.
        displayName: resolveInstanceDisplayName(
          instance.displayName,
          instanceId,
          driverKind,
          isDefault,
        ),
        accentColor,
        isDefault,
      }}
      size="lg"
      className="size-5"
      iconClassName="size-4 text-foreground/80"
    />
  ) : FallbackIconComponent ? (
    <FallbackIconComponent className="size-4 text-foreground/80" aria-hidden />
  ) : null;

  const installFailure = agentInstallFailure(agentStatus);
  const installBlocker = agentStatus.kind === "notInstalled" ? agentStatus.blocker : undefined;
  const tone: AgentRowTone =
    agentStatus.kind === "problem" || installFailure
      ? "error"
      : agentStatus.kind === "needsSignIn" || agentStatus.kind === "notInstalled"
        ? "warning"
        : "none";
  const needs = signInMethodNeeds(driverKind, instance) ?? driverOption?.needs ?? "";
  // Healthy rows say who is signed in and nothing more; a broken one keeps the
  // first sentence of the server's diagnosis.
  // Without an Install button the full guide (with its link) is the only way
  // forward, so it stays whole.
  const showFullGuide = agentStatus.kind === "notInstalled" && !providerInstallView;
  // Unavailable snapshots and other non-reinstall errors truncate on the
  // collapsed row; show the full reason once expanded above the tabs.
  const expandedProblemDetail =
    enabled &&
    agentStatus.kind === "problem" &&
    (liveProvider?.availability === "unavailable" || agentStatus.repair === undefined)
      ? (liveProvider?.unavailableReason ?? liveProvider?.message ?? summary.detail)
      : null;
  const diagnosis =
    tone === "none" || (isExpanded && expandedProblemDetail !== null)
      ? null
      : showFullGuide
        ? (summary.detail ?? null)
        : firstSentenceOf(summary.detail);
  // A signed-out row with a Sign in button says what the agent needs, the same
  // words setup uses; the server's terminal instructions would only compete
  // with the button next to them.
  const statusNode: ReactNode =
    agentStatus.kind === "off" ||
    agentStatus.kind === "installing" ||
    (agentStatus.kind === "needsSignIn" && showRowSignIn) ? (
      agentStatusLine({ status: agentStatus, needs, snapshot: liveProvider })
    ) : installFailure ? (
      installFailure
    ) : installBlocker ? (
      <LinkifiedText text={installBlocker} />
    ) : agentStatus.kind === "checking" ? (
      "Checking…"
    ) : hasAuthenticatedEmail ? (
      <span className="inline-flex max-w-full min-w-0 items-center gap-x-1">
        <ProviderAuthEmail email={authEmail} />
        {/* Ahead of the plan and workspace, which a narrow row cuts off first. */}
        {liveProvider?.auth.securityNotice ? (
          <span className="shrink-0 text-warning">· Security notice</span>
        ) : null}
        {authenticatedDetail ? <span>· {authenticatedDetail}</span> : null}
        {workspaceName ? <span className="truncate">· {workspaceName}</span> : null}
        {runsOnText ? <span className="truncate">· {runsOnText}</span> : null}
        <ProviderAuthEmail email={usageEmailForDisplay} separator prefix="Usage" />
        {signInEndsWarning ? (
          <span className="text-warning">· {signInEndsShortText(signInEndsWarning)}</span>
        ) : null}
      </span>
    ) : showFullGuide ? (
      <span>
        {summary.headline}
        {diagnosis ? (
          <>
            {" · "}
            {isCommunityAgent ? diagnosis : <LinkifiedText text={diagnosis} />}
          </>
        ) : null}
      </span>
    ) : (
      <span className="inline-flex max-w-full min-w-0 items-center gap-x-1">
        <span className="shrink-0">{summary.headline}</span>
        {/* A sign-in with no email (an API key) beside a gateway: the headline names the key. */}
        {runsOnText && summary.headline !== runsOnText ? (
          <span className="shrink-0">· {runsOnText}</span>
        ) : null}
        {diagnosis ? (
          <span className="min-w-0 truncate">
            · {isCommunityAgent ? diagnosis : <LinkifiedText text={diagnosis} />}
          </span>
        ) : null}
      </span>
    );

  const detectionLabel =
    agentStatus.kind === "off" ? agentDetectionLabel(agentStatus.detection, computerLabel) : null;
  const actionsNode: ReactNode = builtInReplacement ? (
    <>
      <span className="text-xs text-muted-foreground">
        {builtInReplacement.label} is now built in
      </span>
      <Button size="xs" variant="outline" onClick={builtInReplacement.onUse}>
        Use the built-in {builtInReplacement.label}
      </Button>
    </>
  ) : agentStatus.kind === "off" ? (
    <>
      {detectionLabel ? (
        <span className="text-xs text-muted-foreground">{detectionLabel}</span>
      ) : null}
      {showPendingInstall ? (
        <span className="text-xs text-muted-foreground">Starting install…</span>
      ) : offAgentAction(agentStatus.detection) === "install" ? (
        <Button
          size="xs"
          variant="outline"
          aria-label={`Install ${displayName}`}
          onClick={() => {
            setPendingInstall(true);
            void onEnabledChange(true).catch(() => setPendingInstall(false));
          }}
        >
          Install
        </Button>
      ) : null}
    </>
  ) : providerInstallView && driverKind ? (
    <ProviderInstallAction
      instanceId={instanceId}
      driverKind={driverKind}
      displayName={displayName}
      recipeDigest={confirmedRecipeDigest}
      view={providerInstallView}
      statusClassName="max-w-64"
    />
  ) : showRowSignIn && (methodRowStep?.kind === "settings" || communityRowStep) ? (
    <Button
      size="xs"
      onClick={() => {
        setDetailsSection("account");
        onExpandedChange(true);
      }}
    >
      {communityRowStep?.label ?? methodRowStep?.label}
    </Button>
  ) : showRowSignIn ? (
    <ProviderSignInAction
      {...(methodRowStep ? { label: methodRowStep.label } : {})}
      instanceId={instanceId}
      displayName={displayName}
      autoStart={autoSignIn}
      onStarted={() => {
        setDetailsSection("account");
        onExpandedChange(true);
        if (autoSignIn) onAutoSignInSettled?.(instanceId);
      }}
    />
  ) : showPendingInstall ? (
    <span className="text-xs text-muted-foreground">Starting install…</span>
  ) : usagePresentation && agentStatus.kind === "ready" ? (
    <ProviderUsageMeter
      usage={usagePresentation}
      displayName={displayName}
      onResetAccountUsage={onResetAccountUsage}
      accountUsageResetInFlight={accountUsageResetInFlight}
      onOpenUsage={() => {
        setDetailsSection("usage");
        onExpandedChange(true);
      }}
      onOpenSignIn={() => {
        setDetailsSection(terminalLoginCommand ? "account" : "usage");
        onExpandedChange(true);
      }}
    />
  ) : null;

  // The row's on/off switch. An agent that is not on this computer has
  // nothing to switch on yet, so its row offers Install instead.
  const toggleNode =
    agentStatus.kind === "off" && offAgentAction(agentStatus.detection) === "install" ? null : (
      <Switch
        checked={enabled}
        aria-label={`Use ${displayName}`}
        className="ms-1"
        onCheckedChange={(checked) => void onEnabledChange(checked)}
      />
    );

  const versionExtraNode = (
    <>
      {String(instanceId) !== String(instance.driver) && !instance.displayName?.trim() ? (
        <code className="truncate rounded bg-muted/60 px-1 py-0.5 text-[10px] text-muted-foreground">
          {instanceId}
        </code>
      ) : null}
      {enabled && versionAdvisory && updateControls.candidate ? (
        <ProviderUpdatePopover
          liveProvider={liveProvider}
          displayName={displayName}
          controls={updateControls}
          trigger={
            <AgentUpdateTag
              version={updateControls.candidate.versionAdvisory.latestVersion}
              aria-label={`Update ${displayName} to ${updateControls.candidate.versionAdvisory.latestVersion}`}
            />
          }
        />
      ) : null}
    </>
  );

  const availableDetailsSections: ReadonlyArray<ProviderDetailsSection> = [
    ...(terminalLoginCommand ? (["account"] as const) : []),
    ...(usagePresentation ? (["usage"] as const) : []),
    ...(driverOption !== undefined ? (["models"] as const) : []),
    "configuration",
  ];
  const activeDetailsSection = availableDetailsSections.includes(detailsSection)
    ? detailsSection
    : (availableDetailsSections[0] ?? "configuration");

  if (isRetiredProviderDriver(instance.driver)) {
    return (
      <AgentRow
        data-testid="provider-instance-row"
        data-provider-instance-id={String(instanceId)}
        data-agent-status="retired"
        icon={iconNode}
        name={displayName}
        label="Retired"
        status="Grok CLI has been retired and replaced by Grok Build. Existing threads stay read-only."
        tone="none"
        dimmed
        actions={
          onRemoveAccount ? (
            <Button size="xs" variant="destructive-outline" onClick={onRemoveAccount}>
              {removeLabel ?? "Remove"}
            </Button>
          ) : null
        }
      />
    );
  }

  return (
    <AgentRow
      data-testid="provider-instance-row"
      data-provider-instance-id={String(instanceId)}
      data-agent-status={agentStatus.kind}
      icon={iconNode}
      name={displayName}
      label={isCommunityAgent ? "Community" : undefined}
      version={enabled ? versionLabel : null}
      versionExtra={versionExtraNode}
      status={statusNode}
      wrapStatus={showFullGuide || installFailure !== null}
      tone={enabled ? tone : "none"}
      dimmed={!enabled}
      actions={
        <>
          {actionsNode}
          {toggleNode}
        </>
      }
      expanded={isExpanded}
      onToggle={() => onExpandedChange(!isExpanded)}
      trailing={
        <Button
          size="icon-xs"
          variant="ghost"
          className="size-6 shrink-0 text-muted-foreground/70 hover:bg-transparent hover:text-foreground data-[pressed]:bg-transparent"
          onClick={() => onExpandedChange(!isExpanded)}
          aria-label={`Toggle ${displayName} details`}
          aria-expanded={isExpanded}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      }
    >
      <Collapsible open={isExpanded} onOpenChange={onExpandedChange}>
        <CollapsibleContent>
          {expandedProblemDetail ? (
            <div
              role="alert"
              className="flex items-start gap-2 border-y border-group-divider bg-destructive/[0.05] px-3.5 py-2.5 text-[12.5px] leading-5 text-foreground dark:bg-destructive/[0.08]"
            >
              <AlertCircleIcon
                className="mt-[3px] size-3.5 shrink-0 text-destructive-foreground"
                aria-hidden
              />
              <p className="min-w-0 flex-1 select-text [overflow-wrap:anywhere]">
                {isCommunityAgent ? (
                  expandedProblemDetail
                ) : (
                  <LinkifiedText text={expandedProblemDetail} />
                )}
              </p>
            </div>
          ) : null}
          <div className="px-3.5">
            <ProviderDetailsNav
              sections={availableDetailsSections}
              activeSection={activeDetailsSection}
              onSectionChange={setDetailsSection}
            />
          </div>

          {activeDetailsSection === "usage" && usagePresentation ? (
            <div className="px-3.5 py-3.5">
              <ProviderUsageDashboard
                usage={usagePresentation}
                displayName={displayName}
                onResetAccountUsage={onResetAccountUsage}
                accountUsageResetInFlight={accountUsageResetInFlight}
                signInAction={
                  usagePresentation.notice?.signIn ? (
                    <ProviderUsageSignIn instanceId={instanceId} className="h-6 px-2 text-[11px]" />
                  ) : undefined
                }
              />
              {usagePresentation.tokenUsage?.scope === "local" ? (
                <div className="mt-4 border-t border-group-divider pt-3 text-[12.5px] text-muted-foreground">
                  This history is from the paired computer.{" "}
                  <Link className="text-foreground hover:text-primary-readable" to="/usage">
                    View all machines
                  </Link>
                </div>
              ) : null}
            </div>
          ) : null}

          {activeDetailsSection === "account" && isCommunityAgent ? (
            <ProviderConfigurationSection
              title="Account & Sign-in"
              description="Runs the sign-in this agent offers."
            >
              {enabled && liveProvider?.availability === "unavailable" ? (
                <p className="text-xs text-muted-foreground">
                  Fix the problem above first, then sign in here.
                </p>
              ) : liveProvider?.enabled === false ? (
                <p className="text-xs text-muted-foreground">Turn {displayName} on to sign in.</p>
              ) : community ? (
                <CommunityAgentAccount
                  instanceId={instanceId}
                  displayName={displayName}
                  liveProvider={liveProvider}
                  community={community}
                  onPickMethod={(methodId) => {
                    const { config: _omit, ...rest } = instance;
                    onUpdate({
                      ...rest,
                      config: nextConfigBlobWithValue(instance.config, "authMethodId", methodId),
                    } as ProviderInstanceConfig);
                  }}
                  onOpenConfiguration={() => setDetailsSection("configuration")}
                  remoteComputerName={remoteComputerName}
                  signInHandoffActive={signInHandoffActive}
                />
              ) : (
                <p className="text-xs text-muted-foreground">Checking {displayName}…</p>
              )}
            </ProviderConfigurationSection>
          ) : null}

          {activeDetailsSection === "account" && terminalLoginCommand && !isCommunityAgent ? (
            <div className="space-y-0">
              <ProviderAccountSignInSection
                instanceId={instanceId}
                driverKind={driverKind}
                displayName={displayName}
                enabled={enabled}
                hasExpandedProblemAlert={expandedProblemDetail !== null}
                liveProvider={liveProvider}
                terminalLoginCommand={terminalLoginCommand}
                idPrefix={`provider-instance-${instanceId}`}
                environment={instance.environment ?? []}
                onEnvironmentChange={updateEnvironment}
                signInHandoffActive={signInHandoffActive}
                instance={instance}
                onSaveInstance={onSaveInstance}
              />
            </div>
          ) : null}

          {activeDetailsSection === "models" && driverOption !== undefined ? (
            <ProviderModelsSection
              instanceId={instanceId}
              driverKind={driverKind}
              models={modelsForDisplay}
              customModels={customModels}
              hiddenModels={hiddenModels}
              favoriteModels={favoriteModels}
              fallbackModels={fallbackModels}
              modelOrder={modelOrder}
              onChange={updateCustomModels}
              onHiddenModelsChange={onHiddenModelsChange}
              onFavoriteModelsChange={onFavoriteModelsChange}
              onFallbackModelsChange={
                driverKind === "claudeAgent" ? updateFallbackModels : undefined
              }
              onModelOrderChange={onModelOrderChange}
            />
          ) : null}

          {activeDetailsSection === "configuration" ? (
            <div className="space-y-0">
              {isSuggestionDriverKind(driverKind) ? (
                <ProviderConfigurationSuggestionsSection
                  driverKind={driverKind}
                  sharedAcrossAccounts={sharedSuggestionAccounts}
                  includePlaceAnchor={suggestionPlaceAnchor}
                />
              ) : null}
              {driverKind === "claudeAgent" ? (
                <ProviderConfigurationClaudeSection
                  sharedAcrossAccounts={sharedSuggestionAccounts}
                  includePlaceAnchor={suggestionPlaceAnchor}
                />
              ) : null}
              {community ? (
                <ProviderConfigurationSection
                  title="About"
                  description="A community agent from the open ACP registry. Threadlines hasn't tested it."
                >
                  <CommunityAgentAbout community={community} version={liveProvider?.version} />
                </ProviderConfigurationSection>
              ) : null}
              <ProviderConfigurationSection
                title="Appearance"
                description="Names and colors used to distinguish provider instances in Threadlines."
              >
                <label htmlFor={`provider-instance-${instanceId}-display-name`} className="block">
                  <span className="text-xs font-medium text-foreground">Display name</span>
                  <DraftInput
                    id={`provider-instance-${instanceId}-display-name`}
                    className="mt-1.5"
                    value={instance.displayName ?? ""}
                    onCommit={updateDisplayName}
                    placeholder={driverOption?.label ?? "Instance label"}
                    spellCheck={false}
                  />
                  <span className="mt-1 block text-xs text-muted-foreground">
                    Optional label shown in the provider list.
                  </span>
                </label>

                <div className="mt-4">
                  <ProviderAccentColorPicker
                    displayName={displayName}
                    value={accentColor}
                    onCommit={updateAccentColor}
                  />
                </div>
              </ProviderConfigurationSection>

              {providerSettingsFieldGroups.runtimeFields.length > 0 ? (
                <ProviderConfigurationSection
                  title="Command & Launch"
                  description="Executable and launch arguments used when this provider starts a session."
                >
                  <ProviderSettingsFields
                    fields={providerSettingsFieldGroups.runtimeFields}
                    value={instance.config}
                    idPrefix={`provider-instance-${instanceId}`}
                    variant="group"
                    onChange={updateConfig}
                  />
                </ProviderConfigurationSection>
              ) : null}

              {isCommunityAgent ? (
                // In the open, not folded away: a key in a variable is how
                // some of these agents sign in, and the Account tab sends
                // people here to set it.
                <section className="border-t border-group-divider px-3.5 py-3">
                  <ProviderEnvironmentEditor
                    environment={instance.environment ?? []}
                    reservedNames={reservedEnvironmentNames}
                    onChange={updateEnvironment}
                  />
                </section>
              ) : driverOption ? (
                <ProviderAdvancedConfigurationSection
                  fields={providerSettingsFieldGroups.advancedFields}
                  value={instance.config}
                  idPrefix={`provider-instance-${instanceId}`}
                  environment={instance.environment ?? []}
                  reservedEnvironmentNames={reservedEnvironmentNames}
                  onChange={updateConfig}
                  onEnvironmentChange={updateEnvironment}
                />
              ) : (
                <div className="border-t border-group-divider px-3.5 py-3">
                  <p className="text-xs text-muted-foreground">
                    This instance uses a driver (
                    <code className="text-foreground">{String(instance.driver)}</code>) that is not
                    shipped with the current build. Configuration values are preserved but cannot be
                    edited from this surface.
                  </p>
                </div>
              )}
            </div>
          ) : null}

          {/* Turning the agent on or off is the row's switch; the footer holds
              only what applies to this account or instance. */}
          {onResetDefaults || (addAccount && !addingAccount) || onRemoveAccount || onDelete ? (
            <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-group-divider px-3.5 py-2.5">
              {onResetDefaults ? (
                <Button size="xs" variant="outline" onClick={onResetDefaults}>
                  <RotateCcwIcon className="size-3" />
                  Reset to defaults
                </Button>
              ) : null}
              {addAccount && !addingAccount ? (
                <Button
                  size="xs"
                  variant="outline"
                  className="mr-auto"
                  onClick={() => setAddingAccount(true)}
                >
                  <PlusIcon className="size-3" />
                  Add another {addAccount.agentName} account
                </Button>
              ) : null}
              {onRemoveAccount ? (
                <Button size="xs" variant="destructive-outline" onClick={onRemoveAccount}>
                  <Trash2Icon className="size-3" />
                  {removeLabel ?? "Remove account"}
                </Button>
              ) : onDelete ? (
                <Button
                  size="xs"
                  variant="destructive-outline"
                  onClick={onDelete}
                  aria-label={`Delete provider instance ${instanceId}`}
                >
                  <Trash2Icon className="size-3" />
                  Delete
                </Button>
              ) : null}
            </div>
          ) : null}
          {addAccount && addingAccount && driverKind ? (
            <AddProviderAccountForm
              driverKind={driverKind}
              agentName={addAccount.agentName}
              existingNames={addAccount.existingNames}
              existingColors={addAccount.existingColors}
              onCancel={() => setAddingAccount(false)}
              onAdded={(newInstanceId, startSignIn) => {
                setAddingAccount(false);
                addAccount.onAdded(newInstanceId, startSignIn);
              }}
            />
          ) : null}
        </CollapsibleContent>
      </Collapsible>
    </AgentRow>
  );
}

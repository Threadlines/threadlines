import { Link } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { GROK_BUILD_INSTANCE_ID, type RetiredGrokHandoffOptions } from "../../retiredProviders";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { ComposerNotice } from "./composerNotices";

export function buildRetiredGrokLockedNotice(input: {
  readonly options: RetiredGrokHandoffOptions;
  readonly canContinueInNewThread: boolean;
  readonly providerSettingsShown: boolean;
  readonly onContinueInPlace: (entry: ProviderInstanceEntry) => void;
  readonly onContinueInNewThread: () => void;
}): ComposerNotice {
  const {
    options,
    canContinueInNewThread,
    providerSettingsShown,
    onContinueInPlace,
    onContinueInNewThread,
  } = input;

  return {
    id: "retired-grok-thread",
    severity: "warning",
    lead: "Grok CLI has been retired.",
    detail: "This thread is read-only.",
    wrapActions: true,
    actions: (
      <>
        {options.grokBuildEntry ? (
          <Button size="xs" onClick={() => onContinueInPlace(options.grokBuildEntry!)}>
            Continue in Grok Build
          </Button>
        ) : providerSettingsShown ? (
          <Button
            size="xs"
            render={<Link to="/settings/providers" search={{ instance: GROK_BUILD_INSTANCE_ID }} />}
          >
            Set up Grok Build
          </Button>
        ) : null}
        {options.otherLiveEntries.length === 1 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => onContinueInPlace(options.otherLiveEntries[0]!)}
          >
            Continue in {options.otherLiveEntries[0]!.displayName}
          </Button>
        ) : options.otherLiveEntries.length > 1 ? (
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="outline" />}>
              Other agent
              <ChevronDownIcon className="size-3" />
            </MenuTrigger>
            <MenuPopup align="end">
              {options.otherLiveEntries.map((entry) => (
                <MenuItem key={entry.instanceId} onClick={() => onContinueInPlace(entry)}>
                  {entry.displayName}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        {canContinueInNewThread ? (
          <Button size="xs" variant="outline" onClick={onContinueInNewThread}>
            Continue in new thread
          </Button>
        ) : null}
      </>
    ),
  };
}

export function buildRetiredGrokUnlockedNotice(input: {
  readonly targetLabel: string;
  readonly onKeepReadOnly: () => void;
}): ComposerNotice {
  return {
    id: "retired-grok-handoff-ready",
    severity: "info",
    lead: `Continuing in ${input.targetLabel}.`,
    detail: "Your conversation recap will carry over on your next message.",
    wrapActions: true,
    actions: (
      <Button size="xs" variant="outline" onClick={input.onKeepReadOnly}>
        Keep read-only
      </Button>
    ),
  };
}

import { placeById } from "@threadlines/shared/appPlaces";

import { ClaudeCodeModeRow, ClaudeWorkflowSizeRow } from "./ThreadsSettings";

/** Settings › Providers › Claude: the place a Claude card's Configuration tab holds. */
export const CLAUDE_SECTION_PLACE = { place: "providers.claude" } as const;

/** Places that open a Claude card's Configuration tab when a link arrives at them. */
export const CLAUDE_CONFIGURATION_PLACES: ReadonlySet<string> = new Set([
  CLAUDE_SECTION_PLACE.place,
  "threads.claudeWorkflowSize",
  "threads.claudeCodeMode",
]);

/**
 * Claude-only settings drawn in a Claude card's Configuration tab, after
 * Suggestions. They are this computer's, one value for every Claude account,
 * so only one card (`includePlaceAnchor`) carries the place for links.
 */
export function ProviderConfigurationClaudeSection({
  sharedAcrossAccounts = false,
  includePlaceAnchor = true,
}: {
  readonly sharedAcrossAccounts?: boolean;
  readonly includePlaceAnchor?: boolean;
}) {
  return (
    <section
      className="border-t border-group-divider"
      data-place={includePlaceAnchor ? CLAUDE_SECTION_PLACE.place : undefined}
    >
      <div className="space-y-0.5 px-3.5 pt-3.5">
        <h4 className="text-[13px] font-medium text-foreground">
          {placeById(CLAUDE_SECTION_PLACE.place).title}
        </h4>
        <p className="text-[12.5px] text-muted-foreground">
          {sharedAcrossAccounts
            ? "Settings of this computer's Claude. They apply to all Claude accounts."
            : "Settings of this computer's Claude."}
        </p>
      </div>
      <div className="pb-1">
        <ClaudeWorkflowSizeRow includePlaceAnchor={includePlaceAnchor} />
        <ClaudeCodeModeRow includePlaceAnchor={includePlaceAnchor} />
      </div>
    </section>
  );
}

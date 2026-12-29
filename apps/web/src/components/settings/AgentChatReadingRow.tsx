import type { ChatReadAccess, ChatReadGrant, EnvironmentId } from "@threadlines/contracts";
import { CHAT_READ_ACCESS_LABELS } from "@threadlines/shared/appPlaces";
import { agentChatReadingMode } from "@threadlines/shared/serverSettings";
import { useState } from "react";

import { requireChatReadsClient, useChatReadsStore } from "../../environments/chatReads/chatReads";
import { describeComputerLinkFailure } from "../../environments/links/computerLinks";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { useSettings } from "../../hooks/useSettings";
import { useStore } from "../../store";
import { formatTimeWithDay } from "../../timestampFormat";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { failureNotice, toastManager } from "../ui/toast";
import { saveAgentChatReading } from "./agentChatReadingSave";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

const ACCESS_ORDER: readonly ChatReadAccess[] = ["off", "ask", "allowed"];
const NO_GRANTS: readonly ChatReadGrant[] = [];

const DESCRIPTIONS: Readonly<Record<ChatReadAccess, string>> = {
  off: "Agents on this computer can't read chats here outside their own project.",
  ask: "Agents on this computer can ask to read chats here outside their own project. You pick which ones each time.",
  allowed:
    "Agents on this computer can read all your chats here without asking. What they read goes to their AI provider.",
};

/**
 * Whether agents here may read the user's chats outside their own project, and
 * the chats they can read now because the user allowed them
 * (docs/design/reading-chats.md). The server can refuse to loosen it from a
 * browser, so the new choice shows once it is saved.
 */
export function AgentChatReadingRow() {
  const mode = useSettings((settings) => agentChatReadingMode(settings));
  const [saving, setSaving] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  // The hosted app has no computer of its own: its settings are the open one's.
  const environmentId = primaryEnvironmentId ?? activeEnvironmentId;
  const grants = useChatReadsStore((state) =>
    environmentId === null
      ? NO_GRANTS
      : (state.byEnvironmentId[environmentId]?.snapshot.grants ?? NO_GRANTS),
  );
  const save = async (next: ChatReadAccess) => {
    setSaving(true);
    await saveAgentChatReading(next);
    setSaving(false);
  };
  return (
    <SettingsRow
      place="threads.agentChatReading"
      description={DESCRIPTIONS[mode]}
      resetAction={
        mode !== "ask" ? (
          <SettingResetButton
            label="agents reading your other chats"
            onClick={() => void save("ask")}
          />
        ) : null
      }
      control={
        <Select
          value={mode}
          disabled={saving}
          onValueChange={(value) => void save(value as ChatReadAccess)}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Agents reading your other chats">
            <SelectValue>{CHAT_READ_ACCESS_LABELS[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {ACCESS_ORDER.map((access) => (
              <SelectItem key={access} value={access}>
                {CHAT_READ_ACCESS_LABELS[access]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {environmentId !== null && grants.length > 0 ? (
        <ul className="mt-2 pb-2.5" aria-label="Agents that can read chats now">
          {grants.map((grant) => (
            <GrantLine key={grant.grantId} environmentId={environmentId} grant={grant} />
          ))}
        </ul>
      ) : null}
    </SettingsRow>
  );
}

function GrantLine({
  environmentId,
  grant,
}: {
  readonly environmentId: EnvironmentId;
  readonly grant: ChatReadGrant;
}) {
  const [removing, setRemoving] = useState(false);
  const nowMs = useSharedAgeTick(60_000);
  const timestampFormat = useSettings((settings) => settings.timestampFormat);
  const computerLabel = useComputerLabel();
  const { from } = grant;
  const computer =
    from === null
      ? null
      : from.environmentId === null
        ? from.label
        : computerLabel(from.environmentId, from.label);
  const who = `${grant.agentName} in "${grant.askerThreadTitle}"${computer === null ? "" : ` on ${computer}`}`;
  const remove = async () => {
    setRemoving(true);
    try {
      await requireChatReadsClient(environmentId).revoke({ grantId: grant.grantId });
    } catch (error) {
      setRemoving(false);
      toastManager.add(
        failureNotice({
          title: "Couldn't remove access",
          reason: describeComputerLinkFailure(error, "Try again."),
        }),
      );
    }
  };
  return (
    <li className="flex items-center gap-3 py-1" data-testid={`chat-read-grant-${grant.grantId}`}>
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 wrap-anywhere text-[13px] leading-[18px] text-foreground">
          {who}
        </p>
        <p className="text-[12.5px] leading-[18px] text-muted-foreground">
          {grant.chatCount} {grant.chatCount === 1 ? "chat" : "chats"}, until{" "}
          {formatTimeWithDay(grant.expiresAt, nowMs, timestampFormat)}
        </p>
      </div>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={removing}
        aria-label={`Remove ${who}`}
        onClick={() => void remove()}
      >
        Remove
      </Button>
    </li>
  );
}

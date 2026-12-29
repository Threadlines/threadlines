import type { ChatReadAccess } from "@threadlines/contracts";

import { describeComputerLinkFailure } from "../../environments/links/computerLinks";
import { updateSettingsAndPersist } from "../../hooks/useSettings";
import { failureNotice, toastManager } from "../ui/toast";

/**
 * Saves whether agents may read the user's other chats, by itself: the server
 * can refuse to loosen it from a browser, and would refuse whatever was saved
 * with it. The choice shows once it is saved, and a refusal says why.
 */
export async function saveAgentChatReading(next: ChatReadAccess): Promise<void> {
  try {
    await updateSettingsAndPersist({ agentChatReading: next }, { optimistic: false });
  } catch (error) {
    toastManager.add(
      failureNotice({
        title: "Couldn't change this setting",
        reason: describeComputerLinkFailure(error, "Try again."),
      }),
    );
  }
}

import { ProviderDriverKind, ProviderInstanceId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderSignInFlowView } from "./providerSignIn";
import { buildProviderSendPreflightNotice } from "./providerReadinessNotice";

describe("buildProviderSendPreflightNotice", () => {
  it("calls an installed agent it can't sign in signed out, not missing", () => {
    const notice = (reason: "notInstalled" | "notAuthenticated", recheckFailed = false) =>
      buildProviderSendPreflightNotice({
        prompt: {
          reason,
          provider: ProviderDriverKind.make("grok"),
          instanceId: ProviderInstanceId.make("grok"),
          providerLabel: "Grok",
          canSignIn: false,
        },
        recheckFailed,
        isRechecking: false,
        signIn: { elsewhere: null } as ProviderSignInFlowView,
        onConfirmSignedIn: () => {},
        onDismiss: () => {},
      });
    expect(notice("notAuthenticated")).toMatchObject({
      lead: "Grok is signed out.",
      detail:
        'Settings shows how to sign in. Then click "I\'ve signed in" to send your held message.',
    });
    expect(notice("notAuthenticated", true).lead).toBe("Still signed out.");
    expect(notice("notInstalled").lead).toBe("Grok isn't installed.");
  });
});

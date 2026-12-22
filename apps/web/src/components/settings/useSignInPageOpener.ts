import { useEffect } from "react";

import { openExternalUrl } from "../../lib/externalLinks";

/** Sign-ins this window started whose page hasn't opened yet: the site, by flow. */
const waitingSites = new Map<string, string>();

/**
 * Opens a sign-in's page once, when its code arrives. The wait belongs to the
 * window, not to the button that started it: a dialog can close before the
 * code comes, and two controls can show the same sign-in. A sign-in started
 * elsewhere, or one that comes back for another site, never opens by itself.
 */
export function useSignInPageOpener({
  flow,
  site,
  status,
  userCode,
  verificationUrl,
}: {
  /** One sign-in per computer and service. */
  readonly flow: string;
  readonly site: string;
  readonly status: "idle" | "running" | "succeeded" | "failed" | "cancelled";
  readonly userCode: string | null;
  /** Null until it's known to be a page we trust to open. */
  readonly verificationUrl: string | null;
}) {
  useEffect(() => {
    if (status !== "running") {
      waitingSites.delete(flow);
    } else if (userCode && verificationUrl && waitingSites.get(flow) === site) {
      waitingSites.delete(flow);
      openExternalUrl(verificationUrl);
    }
  }, [flow, site, status, userCode, verificationUrl]);

  return {
    openWhenReady: () => void waitingSites.set(flow, site),
    forget: () => void waitingSites.delete(flow),
  };
}

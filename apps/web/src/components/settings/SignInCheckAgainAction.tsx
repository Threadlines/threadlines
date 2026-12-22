import type { EnvironmentId, SourceControlProviderAuth } from "@threadlines/contracts";
import { useState } from "react";

import { refreshSourceControlDiscovery } from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

/**
 * Whether a saved sign-in couldn't be checked (offline, VPN down). It may be
 * fine, so offer to check again. Another host's can still be signed in or
 * refused, which `auth.status` says.
 */
export function hasUncheckedSignIn(auth: SourceControlProviderAuth): boolean {
  return (
    auth.status === "unknown" ||
    (auth.accounts ?? []).some((account) => account.status === "unknown")
  );
}

/** Asks the service about the saved sign-in again, once it can be reached. */
export function SignInCheckAgainAction({
  service,
  environmentId,
}: {
  /** The service as people know it: "GitHub". */
  readonly service: string;
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const [checking, setChecking] = useState(false);
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={checking}
      aria-label={`Check again: ${service} sign-in`}
      onClick={() => {
        setChecking(true);
        void refreshSourceControlDiscovery({ environmentId, force: true }).finally(() =>
          setChecking(false),
        );
      }}
    >
      {checking ? <Spinner /> : null}
      Check again
    </Button>
  );
}

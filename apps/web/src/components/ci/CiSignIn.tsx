import { useNavigate } from "@tanstack/react-router";

import { ciErrorReason } from "../../lib/ciReactQuery";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";

/** For an error that `isCiSignInError` knows: `gh` is signed out, or not there at all. */
export function CiSignIn({ error }: { readonly error: unknown }) {
  const navigate = useNavigate();
  const isMissing = ciErrorReason(error) === "missing-tool";
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{isMissing ? "Install GitHub CLI" : "Sign in to GitHub CLI"}</EmptyTitle>
        <EmptyDescription>
          Threadlines reads GitHub Actions through gh on the server.
          {isMissing ? " Install it there, then sign in." : null}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void navigate({ to: "/settings/source-control" });
          }}
        >
          Open Source Control settings
        </Button>
      </EmptyContent>
    </Empty>
  );
}

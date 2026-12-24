import type { CiRepository } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";

import { ciErrorReason } from "../../lib/ciReactQuery";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";

/** A host read through its own command, which can also be missing. */
const TOOLS: Partial<
  Record<CiRepository["provider"], { name: string; reads: string; install?: string }>
> = {
  github: { name: "GitHub CLI", reads: "GitHub Actions through gh" },
  gitlab: { name: "GitLab CLI", reads: "GitLab pipelines through glab" },
  "azure-devops": {
    name: "Azure CLI",
    reads: "Azure Pipelines through az and its azure-devops extension",
    install: "Install what's missing there, then sign in.",
  },
};
const TOKENS: Partial<Record<CiRepository["provider"], { title: string; body: string }>> = {
  bitbucket: {
    title: "Add your Bitbucket token",
    body: "Threadlines reads Bitbucket pipelines with the token saved in Settings.",
  },
  gitea: {
    title: "Sign in to Gitea or Forgejo",
    body: "Add a personal access token for your Codeberg, Gitea, or Forgejo host in Settings.",
  },
};
const MIXED = {
  title: "Sign in to your source control tools",
  body: "Threadlines reads runs on the server with each host's own tool or saved token.",
};

/** For an error that `isCiSignInError` knows: the host's tool is signed out, or not there at all. */
export function CiSignIn({
  error,
  provider,
}: {
  readonly error: unknown;
  /** Null when several hosts ask for it at once. */
  readonly provider: CiRepository["provider"] | null;
}) {
  const navigate = useNavigate();
  const isMissing = ciErrorReason(error) === "missing-tool";
  const tool = provider === null ? undefined : TOOLS[provider];
  const { title, body } = tool
    ? {
        title: isMissing ? `Install ${tool.name}` : `Sign in to ${tool.name}`,
        body: `Threadlines reads ${tool.reads} on the server.${isMissing ? ` ${tool.install ?? "Install it there, then sign in."}` : ""}`,
      }
    : ((provider === null ? undefined : TOKENS[provider]) ?? MIXED);
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{body}</EmptyDescription>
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

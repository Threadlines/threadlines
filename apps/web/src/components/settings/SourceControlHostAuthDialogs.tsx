import type { BitbucketCredentialAuthType, EnvironmentId } from "@threadlines/contracts";
import {
  normalizeAzureDevOpsOrganization,
  normalizeSourceControlAuthHost,
} from "@threadlines/shared/sourceControl";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";

import { jiraSaveCredentialsMutationOptions } from "../../lib/issuesReactQuery";
import {
  saveBitbucketCredentials,
  signInAzureDevOpsPat,
  signInSourceControlToken,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { AzureDevOpsSignInAction } from "./AzureDevOpsSignInAction";
import { GitHubSignInAction } from "./GitHubSignInAction";

type GitHubAuthMethod = "browser" | "token";

function GitHubHostAuthForm({
  onClose,
  environmentId,
  defaultHost,
  isAddingHost,
}: {
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly defaultHost: string;
  readonly isAddingHost: boolean;
}) {
  const hostId = useId();
  const tokenId = useId();
  const [host, setHost] = useState(defaultHost);
  const [method, setMethod] = useState<GitHubAuthMethod>("browser");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedHost = host.trim();
  const requireExplicitHost = isAddingHost && defaultHost.length === 0;
  const normalizedHost =
    trimmedHost.length === 0
      ? requireExplicitHost
        ? null
        : "github.com"
      : normalizeSourceControlAuthHost(trimmedHost);
  const hostInvalid = trimmedHost.length > 0 && normalizedHost === null;
  const browserHostReady = normalizedHost !== null;
  const { githubAuth } = useSourceControlSetup({ environmentId });
  const browserSignInRunning =
    githubAuth.status === "running" && (githubAuth.host ?? "github.com") === normalizedHost;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (method !== "token" || submitting) return;
    if (normalizedHost === null) {
      setError("Enter a valid GitHub hostname, such as github.com or github.company.internal.");
      return;
    }
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      setError("Enter a personal access token.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await signInSourceControlToken({
        environmentId,
        provider: "github",
        host: normalizedHost,
        token: trimmedToken,
      });
      setToken("");
      onClose();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not sign in to GitHub.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={hostId} className="text-xs font-medium text-foreground">
            Hostname
          </Label>
          <Input
            id={hostId}
            size="sm"
            className="font-mono text-xs"
            value={host}
            placeholder="github.company.internal"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setHost(event.target.value);
              setError(null);
            }}
          />
          {hostInvalid ? (
            <p className="text-xs text-destructive-foreground">
              Enter a hostname like github.com or github.company.internal (no path or http://).
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {requireExplicitHost
                ? "Enter your GitHub Enterprise hostname, or enter github.com to add another GitHub.com account."
                : "Leave blank or enter github.com for GitHub.com, or enter your Enterprise hostname."}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-medium text-foreground">Sign-in method</span>
          <SegmentedControl<GitHubAuthMethod>
            value={method}
            onValueChange={(next) => {
              setMethod(next);
              setError(null);
            }}
          >
            <SegmentedControlItem value="browser">Browser</SegmentedControlItem>
            <SegmentedControlItem value="token">Access token</SegmentedControlItem>
          </SegmentedControl>
        </div>

        {method === "browser" ? (
          <div className="space-y-3 rounded-lg bg-muted/50 px-3.5 py-3">
            {browserSignInRunning ? null : (
              <p className="text-xs text-muted-foreground">
                {browserHostReady ? (
                  <>
                    Opens <span className="font-mono text-foreground">{normalizedHost}</span> in
                    your browser and gives you a one-time code to enter there.
                  </>
                ) : (
                  "Enter a hostname above to sign in with your browser."
                )}
              </p>
            )}
            {browserHostReady ? (
              <GitHubSignInAction
                environmentId={environmentId}
                host={normalizedHost}
                buttonLabel="Start browser sign-in"
                align="start"
                panelClassName="bg-transparent p-0"
                onSucceeded={onClose}
              />
            ) : null}
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={tokenId} className="text-xs font-medium text-foreground">
              Personal access token
            </Label>
            <Input
              id={tokenId}
              type="password"
              size="sm"
              className="font-mono text-xs"
              value={token}
              placeholder="ghp_…"
              spellCheck={false}
              autoComplete="off"
              disabled={submitting}
              onChange={(event) => {
                setToken(event.target.value);
                setError(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              Include <code className="font-mono">repo</code>,{" "}
              <code className="font-mono">read:org</code> and{" "}
              <code className="font-mono">workflow</code> scopes. Sent to{" "}
              <code className="font-mono">gh</code> over stdin and never logged.
            </p>
          </div>
        )}

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          Close
        </Button>
        {method === "token" ? (
          <Button
            type="submit"
            size="sm"
            disabled={submitting || normalizedHost === null || token.trim().length === 0}
          >
            {submitting ? "Signing in…" : "Sign in"}
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  );
}

export function GitHubHostAuthDialog({
  open,
  onOpenChange,
  environmentId,
  defaultHost,
  isAddingHost,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly defaultHost: string;
  readonly isAddingHost: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isAddingHost ? "Add GitHub host" : "Sign in to GitHub"}</DialogTitle>
          <DialogDescription>
            Connect github.com or a GitHub Enterprise Server host using GitHub CLI on this server.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <GitHubHostAuthForm
            onClose={() => onOpenChange(false)}
            environmentId={environmentId}
            defaultHost={defaultHost}
            isAddingHost={isAddingHost}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function GitLabHostAuthForm({
  onClose,
  environmentId,
  defaultHost,
  isAddingHost,
}: {
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly defaultHost: string;
  readonly isAddingHost: boolean;
}) {
  const hostId = useId();
  const tokenId = useId();
  const [host, setHost] = useState(defaultHost);
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedHost = host.trim();
  const requireExplicitHost = isAddingHost && defaultHost.length === 0;
  const normalizedHost =
    trimmedHost.length === 0
      ? requireExplicitHost
        ? null
        : "gitlab.com"
      : normalizeSourceControlAuthHost(trimmedHost);
  const hostInvalid = trimmedHost.length > 0 && normalizedHost === null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (normalizedHost === null) {
      setError("Enter a valid GitLab hostname, such as gitlab.com or gitlab.company.internal.");
      return;
    }
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      setError("Enter a personal access token.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await signInSourceControlToken({
        environmentId,
        provider: "gitlab",
        host: normalizedHost,
        token: trimmedToken,
      });
      setToken("");
      onClose();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not sign in to GitLab.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={hostId} className="text-xs font-medium text-foreground">
            Hostname
          </Label>
          <Input
            id={hostId}
            size="sm"
            className="font-mono text-xs"
            value={host}
            placeholder="gitlab.company.internal"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setHost(event.target.value);
              setError(null);
            }}
          />
          {hostInvalid ? (
            <p className="text-xs text-destructive-foreground">
              Enter a hostname like gitlab.com or gitlab.company.internal (no path or http://).
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {requireExplicitHost
                ? "Enter your self-hosted GitLab hostname, or enter gitlab.com."
                : "Leave blank or enter gitlab.com for GitLab.com, or enter your self-hosted domain."}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={tokenId} className="text-xs font-medium text-foreground">
            Personal access token
          </Label>
          <Input
            id={tokenId}
            type="password"
            size="sm"
            className="font-mono text-xs"
            value={token}
            placeholder="glpat-…"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setToken(event.target.value);
              setError(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            Include <code className="font-mono">api</code> or{" "}
            <code className="font-mono">read_api</code> scope. Verified before updating{" "}
            <code className="font-mono">glab</code> so an invalid token never replaces a working
            sign-in.
          </p>
        </div>

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={submitting || normalizedHost === null || token.trim().length === 0}
        >
          {submitting ? "Verifying…" : "Verify and sign in"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function GitLabHostAuthDialog({
  open,
  onOpenChange,
  environmentId,
  defaultHost,
  isAddingHost,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly defaultHost: string;
  readonly isAddingHost: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isAddingHost ? "Add GitLab host" : "Sign in to GitLab"}</DialogTitle>
          <DialogDescription>
            Verify a personal access token and sign in with GitLab CLI (glab) on this server.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <GitLabHostAuthForm
            onClose={() => onOpenChange(false)}
            environmentId={environmentId}
            defaultHost={defaultHost}
            isAddingHost={isAddingHost}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function GiteaHostAuthForm({
  onClose,
  environmentId,
}: {
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const hostId = useId();
  const tokenId = useId();
  const [host, setHost] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedHost = host.trim();
  const normalizedHost =
    trimmedHost.length > 0 ? normalizeSourceControlAuthHost(trimmedHost) : null;
  const hostInvalid = trimmedHost.length > 0 && normalizedHost === null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (normalizedHost === null) {
      setError("Enter a valid hostname, such as codeberg.org or git.company.com.");
      return;
    }
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      setError("Enter a personal access token.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await signInSourceControlToken({
        environmentId,
        provider: "gitea",
        host: normalizedHost,
        token: trimmedToken,
      });
      setToken("");
      onClose();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not sign in to Gitea or Forgejo.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={hostId} className="text-xs font-medium text-foreground">
            Hostname
          </Label>
          <Input
            id={hostId}
            size="sm"
            className="font-mono text-xs"
            value={host}
            placeholder="codeberg.org or git.company.com"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setHost(event.target.value);
              setError(null);
            }}
          />
          {hostInvalid ? (
            <p className="text-xs text-destructive-foreground">
              Enter a hostname like codeberg.org or git.company.com:8443 (no path or http://).
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Enter your Codeberg, Gitea, or Forgejo HTTPS host. Include a port if needed.
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={tokenId} className="text-xs font-medium text-foreground">
            Personal access token
          </Label>
          <Input
            id={tokenId}
            type="password"
            size="sm"
            className="font-mono text-xs"
            value={token}
            placeholder="Token with repository, issue, and user scopes"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setToken(event.target.value);
              setError(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            Include <code className="font-mono">read:user</code>,{" "}
            <code className="font-mono">write:repository</code>, and{" "}
            <code className="font-mono">write:issue</code> scopes. Verified over HTTPS before saving
            on this server.
          </p>
        </div>

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={submitting || normalizedHost === null || token.trim().length === 0}
        >
          {submitting ? "Verifying…" : "Verify and sign in"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function GiteaHostAuthDialog({
  open,
  onOpenChange,
  environmentId,
  isAddingHost,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly isAddingHost: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {isAddingHost ? "Add Gitea / Forgejo host" : "Sign in to Gitea / Forgejo"}
          </DialogTitle>
          <DialogDescription>
            Verify a personal access token against your Codeberg, Gitea, or Forgejo host and store
            it privately on this server.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <GiteaHostAuthForm onClose={() => onOpenChange(false)} environmentId={environmentId} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function BitbucketCredentialsForm({
  onClose,
  environmentId,
  initialAuthType,
  initialEmail,
}: {
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly initialAuthType: BitbucketCredentialAuthType;
  readonly initialEmail: string;
}) {
  const emailId = useId();
  const apiTokenId = useId();
  const accessTokenId = useId();
  const repositoryId = useId();
  const [authType, setAuthType] = useState<BitbucketCredentialAuthType>(initialAuthType);
  const [email, setEmail] = useState(initialEmail);
  const [apiToken, setApiToken] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [repository, setRepository] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit =
    authType === "api-token"
      ? email.trim().length > 0 && apiToken.trim().length > 0
      : accessToken.trim().length > 0;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || !canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      if (authType === "api-token") {
        await saveBitbucketCredentials({
          environmentId,
          authType: "api-token",
          email: email.trim(),
          apiToken: apiToken.trim(),
        });
      } else {
        const trimmedRepo = repository.trim();
        await saveBitbucketCredentials({
          environmentId,
          authType: "access-token",
          accessToken: accessToken.trim(),
          ...(trimmedRepo.length > 0 ? { repository: trimmedRepo } : {}),
        });
      }
      setApiToken("");
      setAccessToken("");
      onClose();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not save Bitbucket credentials.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        <div className="space-y-2">
          <span className="block text-xs font-medium text-foreground">Credential type</span>
          <SegmentedControl<BitbucketCredentialAuthType>
            value={authType}
            onValueChange={(next) => {
              setAuthType(next);
              setError(null);
            }}
          >
            <SegmentedControlItem value="api-token">Email & API token</SegmentedControlItem>
            <SegmentedControlItem value="access-token">Access token</SegmentedControlItem>
          </SegmentedControl>
        </div>

        {authType === "api-token" ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={emailId} className="text-xs font-medium text-foreground">
                Atlassian email
              </Label>
              <Input
                id={emailId}
                type="email"
                size="sm"
                className="text-xs"
                value={email}
                placeholder="you@company.com"
                spellCheck={false}
                autoComplete="off"
                disabled={submitting}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setError(null);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={apiTokenId} className="text-xs font-medium text-foreground">
                API token
              </Label>
              <Input
                id={apiTokenId}
                type="password"
                size="sm"
                className="font-mono text-xs"
                value={apiToken}
                placeholder="ATATT…"
                spellCheck={false}
                autoComplete="off"
                disabled={submitting}
                onChange={(event) => {
                  setApiToken(event.target.value);
                  setError(null);
                }}
              />
              <p className="text-xs text-muted-foreground">
                Create an API token with Bitbucket scopes in Atlassian account security settings.
                The CI page also needs read:pipeline:bitbucket and write:pipeline:bitbucket.
              </p>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={accessTokenId} className="text-xs font-medium text-foreground">
                Access token
              </Label>
              <Input
                id={accessTokenId}
                type="password"
                size="sm"
                className="font-mono text-xs"
                value={accessToken}
                placeholder="Workspace, project, or repository access token"
                spellCheck={false}
                autoComplete="off"
                disabled={submitting}
                onChange={(event) => {
                  setAccessToken(event.target.value);
                  setError(null);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={repositoryId} className="text-xs font-medium text-foreground">
                Repository to verify (optional)
              </Label>
              <Input
                id={repositoryId}
                size="sm"
                className="font-mono text-xs"
                value={repository}
                placeholder="workspace/repository"
                spellCheck={false}
                autoComplete="off"
                disabled={submitting}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setError(null);
                }}
              />
              <p className="text-xs text-muted-foreground">
                Optional for workspace tokens with workspace read access. Enter a private repository
                (workspace/repo) to verify a repository-scoped access token.
              </p>
            </div>
          </>
        )}

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={submitting || !canSubmit}>
          {submitting ? "Verifying…" : "Verify and save"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function BitbucketCredentialsDialog({
  open,
  onOpenChange,
  environmentId,
  initialAuthType,
  initialEmail,
  isUpdating,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly initialAuthType: BitbucketCredentialAuthType;
  readonly initialEmail: string;
  readonly isUpdating: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {isUpdating ? "Update Bitbucket credentials" : "Configure Bitbucket Cloud"}
          </DialogTitle>
          <DialogDescription>
            Credentials are verified against Bitbucket Cloud and stored privately on this server.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <BitbucketCredentialsForm
            onClose={() => onOpenChange(false)}
            environmentId={environmentId}
            initialAuthType={initialAuthType}
            initialEmail={initialEmail}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

type AzureDevOpsAuthMethod = "browser" | "token";

function AzureDevOpsHostAuthForm({
  onClose,
  environmentId,
  hasEntraSignedIn,
  isEnvPatActive,
}: {
  readonly onClose: () => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly hasEntraSignedIn: boolean;
  readonly isEnvPatActive: boolean;
}) {
  const organizationId = useId();
  const tokenId = useId();
  const { azureAuth } = useSourceControlSetup({ environmentId });
  const browserSignInRunning = azureAuth?.status === "running";
  const [method, setMethod] = useState<AzureDevOpsAuthMethod>(
    isEnvPatActive || browserSignInRunning ? "browser" : hasEntraSignedIn ? "token" : "browser",
  );
  const [organization, setOrganization] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveMethod: AzureDevOpsAuthMethod =
    isEnvPatActive || browserSignInRunning ? "browser" : method;

  const trimmedOrganization = organization.trim();
  const normalizedOrganization =
    trimmedOrganization.length > 0 ? normalizeAzureDevOpsOrganization(trimmedOrganization) : null;
  const organizationInvalid = trimmedOrganization.length > 0 && normalizedOrganization === null;
  const canSubmit = normalizedOrganization !== null && token.trim().length > 0;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (effectiveMethod !== "token" || isEnvPatActive || browserSignInRunning || submitting) return;
    if (normalizedOrganization === null) {
      setError(
        "Enter a valid Azure DevOps organization name or URL (for example contoso or https://dev.azure.com/contoso).",
      );
      return;
    }
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      setError("Paste a personal access token.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await signInAzureDevOpsPat({
        environmentId,
        organization: normalizedOrganization,
        token: trimmedToken,
      });
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : `Could not sign in to Azure DevOps organization ${normalizedOrganization}.`,
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        {!isEnvPatActive ? (
          <div className="space-y-2">
            <span className="block text-xs font-medium text-foreground">Sign-in method</span>
            <SegmentedControl<AzureDevOpsAuthMethod>
              value={effectiveMethod}
              onValueChange={(value) => {
                if (browserSignInRunning) return;
                setMethod(value);
                setError(null);
              }}
              aria-label="Azure DevOps sign-in method"
            >
              <SegmentedControlItem value="browser" disabled={submitting}>
                Browser
              </SegmentedControlItem>
              <SegmentedControlItem value="token" disabled={submitting || browserSignInRunning}>
                Access token
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
        ) : null}

        {effectiveMethod === "browser" ? (
          <div className="space-y-3 rounded-lg bg-muted/50 px-3.5 py-3">
            {browserSignInRunning ? null : (
              <p className="text-xs text-muted-foreground">
                Sign in to Azure CLI with Microsoft Entra ID using a browser device code. Unlocks
                repository browsing across organizations, pull requests, inline diffs, automation,
                and Azure Boards.
              </p>
            )}
            {isEnvPatActive ? (
              <p className="text-xs text-muted-foreground">
                <code className="font-mono text-foreground">AZURE_DEVOPS_EXT_PAT</code> is set on
                this server, so organization tokens are managed by server environment variables.
              </p>
            ) : null}
            <AzureDevOpsSignInAction
              environmentId={environmentId}
              buttonLabel="Start browser sign-in"
              align="start"
              panelClassName="bg-transparent p-0"
              onSucceeded={onClose}
            />
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={organizationId}>Organization</Label>
              <Input
                id={organizationId}
                type="text"
                size="sm"
                value={organization}
                onChange={(event) => {
                  setOrganization(event.target.value);
                  setError(null);
                }}
                placeholder="contoso or https://dev.azure.com/contoso"
                spellCheck={false}
                autoComplete="off"
                autoFocus
                disabled={submitting}
              />
              {organizationInvalid ? (
                <p className="text-xs text-destructive-foreground">
                  Enter an Azure DevOps organization name,{" "}
                  <code className="font-mono">https://dev.azure.com/org</code>, or{" "}
                  <code className="font-mono">https://org.visualstudio.com</code>.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Enter your Azure DevOps organization name or URL.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={tokenId}>Personal access token</Label>
              <Input
                id={tokenId}
                type="password"
                size="sm"
                value={token}
                onChange={(event) => {
                  setToken(event.target.value);
                  setError(null);
                }}
                placeholder="Paste your Azure DevOps PAT"
                autoComplete="off"
                disabled={submitting}
              />
              <p className="text-xs text-muted-foreground">
                Verified directly against Azure DevOps and stored via Azure CLI&apos;s credential
                store (OS keyring when available, or a local file fallback without a keyring).
                Supports pull requests, Git actions, and browsing repositories in this organization;
                Azure Boards requires Microsoft Entra ID.
              </p>
            </div>
          </>
        )}

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          {effectiveMethod === "browser" ? "Close" : "Cancel"}
        </Button>
        {effectiveMethod === "token" ? (
          <Button type="submit" size="sm" disabled={submitting || !canSubmit}>
            {submitting ? "Signing in…" : "Sign in"}
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  );
}

export function AzureDevOpsHostAuthDialog({
  open,
  onOpenChange,
  environmentId,
  hasEntraSignedIn,
  isEnvPatActive,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly hasEntraSignedIn: boolean;
  readonly isEnvPatActive: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {hasEntraSignedIn && !isEnvPatActive
              ? "Add Azure DevOps organization"
              : "Sign in to Azure DevOps"}
          </DialogTitle>
          <DialogDescription>
            Credentials are stored by Azure CLI on this server and never leave it.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <AzureDevOpsHostAuthForm
            onClose={() => onOpenChange(false)}
            environmentId={environmentId}
            hasEntraSignedIn={hasEntraSignedIn}
            isEnvPatActive={isEnvPatActive}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

const JIRA_CLOUD_SITE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/u;

/**
 * Reads what the user typed as a Jira Cloud site: `acme`, `acme.atlassian.net`, or a
 * pasted `https://acme.atlassian.net/jira/...` URL all become `acme.atlassian.net`.
 * Anything outside `*.atlassian.net` is rejected so the token never goes elsewhere.
 */
export function normalizeJiraSiteInput(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (value.length === 0) return null;
  value = value.replace(/^https?:\/\//u, "");
  value = value.split(/[/?#]/u)[0] ?? "";
  if (value.length === 0) return null;
  if (!value.includes(".")) value = `${value}.atlassian.net`;
  return JIRA_CLOUD_SITE_PATTERN.test(value) ? value : null;
}

function JiraCredentialsForm({
  onClose,
  environmentId,
  initialSite,
  initialEmail,
  siteLocked,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly initialSite: string;
  readonly initialEmail: string;
  readonly siteLocked: boolean;
}) {
  const siteId = useId();
  const emailId = useId();
  const tokenId = useId();
  const queryClient = useQueryClient();
  const saveMutation = useMutation(
    jiraSaveCredentialsMutationOptions({ environmentId, queryClient }),
  );
  const [site, setSite] = useState(initialSite);
  const [email, setEmail] = useState(initialEmail);
  const [apiToken, setApiToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submitting = saveMutation.isPending;
  const normalizedSite = normalizeJiraSiteInput(site);
  const siteInvalid = site.trim().length > 0 && normalizedSite === null;
  const canSubmit =
    !submitting && normalizedSite !== null && email.trim().length > 0 && apiToken.trim().length > 0;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || normalizedSite === null) return;
    setError(null);
    saveMutation.mutate(
      { site: normalizedSite, email: email.trim(), apiToken: apiToken.trim() },
      {
        onSuccess: (status) => {
          const saved = status.sites.find((entry) => entry.host === normalizedSite);
          if (saved && saved.status !== "authenticated") {
            setError(saved.detail ?? `Jira didn't accept these credentials for ${normalizedSite}.`);
            return;
          }
          setApiToken("");
          onClose();
        },
        onError: (cause) => {
          setError(cause instanceof Error ? cause.message : "Could not connect to Jira Cloud.");
        },
      },
    );
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <DialogPanel className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={siteId} className="text-xs font-medium text-foreground">
            Jira Cloud site
          </Label>
          <Input
            id={siteId}
            size="sm"
            className="font-mono text-xs"
            value={site}
            placeholder="acme.atlassian.net"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting || siteLocked}
            onChange={(event) => {
              setSite(event.target.value);
              setError(null);
            }}
          />
          {siteInvalid ? (
            <p className="text-xs text-destructive-foreground">
              Enter a site ending in .atlassian.net, such as acme.atlassian.net.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              The address you open Jira at. Only *.atlassian.net sites are supported.
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={emailId} className="text-xs font-medium text-foreground">
            Atlassian email
          </Label>
          <Input
            id={emailId}
            type="email"
            size="sm"
            className="text-xs"
            value={email}
            placeholder="you@company.com"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setEmail(event.target.value);
              setError(null);
            }}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={tokenId} className="text-xs font-medium text-foreground">
            API token
          </Label>
          <Input
            id={tokenId}
            type="password"
            size="sm"
            className="font-mono text-xs"
            value={apiToken}
            placeholder="ATATT…"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(event) => {
              setApiToken(event.target.value);
              setError(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            Create one in Atlassian account settings under Security. Classic tokens and tokens with
            Jira scopes both work; Threadlines detects which kind you pasted.
          </p>
        </div>

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {submitting ? "Verifying…" : "Verify and save"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function JiraCredentialsDialog({
  open,
  onOpenChange,
  environmentId,
  initialSite = "",
  initialEmail = "",
  isUpdating = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly initialSite?: string;
  readonly initialEmail?: string;
  readonly isUpdating?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {isUpdating ? "Update Jira Cloud credentials" : "Connect Jira Cloud"}
          </DialogTitle>
          <DialogDescription>
            Credentials are checked against your Jira site and stored privately on this server.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <JiraCredentialsForm
            onClose={() => onOpenChange(false)}
            environmentId={environmentId}
            initialSite={initialSite}
            initialEmail={initialEmail}
            siteLocked={isUpdating && initialSite.length > 0}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

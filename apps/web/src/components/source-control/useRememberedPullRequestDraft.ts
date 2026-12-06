import type { SourceControlProviderKind } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

/**
 * Remembered per repository: whether new pull/merge requests default to draft.
 * Stored under `providerKind:repository` when known, falling back to `cwd`
 * before preflight resolves the host repository.
 */
const CREATE_PR_DRAFT_STORAGE_PREFIX = "threadlines:source-control:create-pr-draft:v1";

export function createPullRequestDraftStorageScope(input: {
  readonly providerKind?: SourceControlProviderKind | null | undefined;
  readonly repository?: string | null | undefined;
  readonly cwd: string;
}): string {
  const repository = input.repository?.trim();
  if (input.providerKind && repository) {
    return `${input.providerKind}:${repository.toLowerCase()}`;
  }
  return `cwd:${input.cwd}`;
}

export function useRememberedPullRequestDraft(input: {
  readonly providerKind?: SourceControlProviderKind | null | undefined;
  readonly repository?: string | null | undefined;
  readonly cwd: string;
}) {
  return useLocalStorage(
    `${CREATE_PR_DRAFT_STORAGE_PREFIX}:${createPullRequestDraftStorageScope(input)}`,
    false,
    Schema.Boolean,
  );
}

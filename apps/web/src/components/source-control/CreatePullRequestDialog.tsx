import type {
  EnvironmentId,
  GitPreparePullRequestDraftResult,
  ProjectId,
  SourceControlProviderInfo,
} from "@threadlines/contracts";
import { formatGitErrorMessage } from "@threadlines/shared/git";
import { useMutation } from "@tanstack/react-query";
import {
  ArrowRightIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  RefreshCwIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { openExternalUrl } from "~/lib/externalLinks";
import {
  gitGeneratePullRequestDraftMutationOptions,
  gitPreparePullRequestDraftMutationOptions,
} from "~/lib/gitReactQuery";
import { cn } from "~/lib/utils";
import { getSourceControlPresentation } from "~/sourceControlPresentation";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { LabeledField } from "../ui/labeled-field";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useRememberedPullRequestDraft } from "./useRememberedPullRequestDraft";

const NO_TEMPLATE_VALUE = "__none__";

export interface CreatePullRequestSubmitPayload {
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly baseBranch: string;
  readonly featureBranch: boolean;
  readonly expectedBranch?: string | undefined;
  readonly expectedHeadSha?: string | undefined;
}

export type CreatePullRequestSubmitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface CreatePullRequestDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly cwd: string;
  readonly featureBranch: boolean;
  readonly vcsKind?: "git" | "jj" | "unknown" | undefined;
  readonly provider: SourceControlProviderInfo | null | undefined;
  readonly onOpenExistingPr?:
    | ((pr: { readonly number: number; readonly url: string }) => void)
    | undefined;
  readonly onSubmit: (
    payload: CreatePullRequestSubmitPayload,
  ) => Promise<CreatePullRequestSubmitResult>;
}

/**
 * Editable pre-submit dialog for creating a pull request or merge request.
 *
 * Loads target branch metadata and repository templates immediately, then
 * fills in an AI-generated title and description in the background without
 * clobbering user edits. Keeps the dialog open with the user's draft intact
 * if submission fails (including when the checkout moved while the dialog was
 * open).
 */
export function CreatePullRequestDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  cwd,
  featureBranch,
  vcsKind,
  provider,
  onOpenExistingPr,
  onSubmit,
}: CreatePullRequestDialogProps) {
  const isJj = vcsKind === "jj";
  const refNoun = isJj ? "bookmark" : "branch";
  const [prepared, setPrepared] = useState<GitPreparePullRequestDraftResult | null>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);

  const presentation = getSourceControlPresentation(prepared?.provider ?? provider);
  const { shortLabel, singular } = presentation.terminology;

  const { mutateAsync: prepareDraftAsync } = useMutation(
    gitPreparePullRequestDraftMutationOptions({ environmentId, cwd, projectId }),
  );
  const { mutateAsync: generateDraftAsync } = useMutation(
    gitGeneratePullRequestDraftMutationOptions({ environmentId, cwd, projectId }),
  );

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [bodyMode, setBodyMode] = useState<"write" | "preview">("write");
  const [selectedTemplatePath, setSelectedTemplatePath] = useState<string | null>(null);
  const [pendingTemplatePath, setPendingTemplatePath] = useState<string | null>(null);

  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Set when a failed attempt already made the new branch, so the next one uses it.
  const [branchAlreadyCreated, setBranchAlreadyCreated] = useState(false);
  const createsBranch = featureBranch && !branchAlreadyCreated;

  const [rememberedDraft, setRememberedDraft] = useRememberedPullRequestDraft({
    providerKind: prepared?.provider?.kind ?? provider?.kind,
    repository: prepared?.repository,
    cwd,
  });
  const [draft, setDraft] = useState(rememberedDraft);

  const openRef = useRef(open);
  openRef.current = open;
  const prepareRequestIdRef = useRef(0);
  const generateRequestIdRef = useRef(0);
  // Monotonic edit counters per field: background generation (initial or
  // Regenerate) only fills a field if the user has not edited it since that
  // generation started.
  const titleEditVersionRef = useRef(0);
  const bodyEditVersionRef = useRef(0);
  const draftTouchedRef = useRef(false);
  const lastAppliedRawTemplateRef = useRef<string | null>(null);

  // Sync the checkbox with the repository's remembered draft state once
  // preflight resolves the host repository, unless the user already toggled it.
  useEffect(() => {
    if (!draftTouchedRef.current) {
      setDraft(rememberedDraft);
    }
  }, [rememberedDraft]);

  const runGenerate = useCallback(
    (input: {
      readonly preparedDraft: GitPreparePullRequestDraftResult;
      readonly templatePath: string | null;
    }) => {
      const requestId = ++generateRequestIdRef.current;
      const startTitleVersion = titleEditVersionRef.current;
      const startBodyVersion = bodyEditVersionRef.current;
      setIsGenerating(true);
      setGenerateError(null);

      void generateDraftAsync({
        featureBranch: createsBranch,
        ...(input.preparedDraft.expectedBranch
          ? { expectedBranch: input.preparedDraft.expectedBranch }
          : {}),
        ...(input.preparedDraft.expectedHeadSha
          ? { expectedHeadSha: input.preparedDraft.expectedHeadSha }
          : {}),
        templatePath: input.templatePath,
      }).then(
        (result) => {
          if (!openRef.current || requestId !== generateRequestIdRef.current) {
            return;
          }
          setIsGenerating(false);
          if (titleEditVersionRef.current === startTitleVersion) {
            setTitle(result.title);
          }
          if (bodyEditVersionRef.current === startBodyVersion) {
            setBody(result.body);
            lastAppliedRawTemplateRef.current = null;
            setPendingTemplatePath(null);
          }
        },
        (error: unknown) => {
          if (!openRef.current || requestId !== generateRequestIdRef.current) {
            return;
          }
          setIsGenerating(false);
          setGenerateError(formatGitErrorMessage(error));
        },
      );
    },
    [createsBranch, generateDraftAsync],
  );

  const runPrepare = useCallback(() => {
    const requestId = ++prepareRequestIdRef.current;
    generateRequestIdRef.current += 1;
    setIsPreparing(true);
    setPrepareError(null);
    setPrepared(null);
    setIsGenerating(false);
    setGenerateError(null);
    setSubmitError(null);
    setPendingTemplatePath(null);

    void prepareDraftAsync({ featureBranch }).then(
      (result) => {
        if (!openRef.current || requestId !== prepareRequestIdRef.current) {
          return;
        }
        setIsPreparing(false);
        setPrepared(result);
        if (result.existingPr) {
          return;
        }
        if (titleEditVersionRef.current === 0) {
          setTitle(result.defaultTitle);
        }
        const defaultTemplatePath = result.defaultTemplatePath ?? null;
        setSelectedTemplatePath(defaultTemplatePath);
        const defaultTemplate = defaultTemplatePath
          ? (result.templates.find((entry) => entry.path === defaultTemplatePath) ?? null)
          : null;
        if (bodyEditVersionRef.current === 0 && defaultTemplate) {
          setBody(defaultTemplate.content);
          lastAppliedRawTemplateRef.current = defaultTemplate.content;
        }
        runGenerate({
          preparedDraft: result,
          templatePath: defaultTemplatePath,
        });
      },
      (error: unknown) => {
        if (!openRef.current || requestId !== prepareRequestIdRef.current) {
          return;
        }
        setIsPreparing(false);
        setPrepareError(formatGitErrorMessage(error));
      },
    );
  }, [featureBranch, prepareDraftAsync, runGenerate]);

  useEffect(() => {
    if (!open) {
      prepareRequestIdRef.current += 1;
      generateRequestIdRef.current += 1;
      return;
    }
    titleEditVersionRef.current = 0;
    bodyEditVersionRef.current = 0;
    draftTouchedRef.current = false;
    lastAppliedRawTemplateRef.current = null;
    setTitle("");
    setBody("");
    setBodyMode("write");
    setSelectedTemplatePath(null);
    setPendingTemplatePath(null);
    setDraft(rememberedDraft);
    setIsSubmitting(false);
    setSubmitError(null);
    setBranchAlreadyCreated(false);
    runPrepare();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset and load once per dialog open/target
  }, [open, environmentId, cwd, featureBranch]);

  const templates = prepared?.templates ?? [];
  const selectedTemplate = useMemo(
    () =>
      selectedTemplatePath
        ? (templates.find((entry) => entry.path === selectedTemplatePath) ?? null)
        : null,
    [selectedTemplatePath, templates],
  );
  const pendingTemplate = useMemo(
    () =>
      pendingTemplatePath
        ? (templates.find((entry) => entry.path === pendingTemplatePath) ?? null)
        : null,
    [pendingTemplatePath, templates],
  );

  const handleSelectTemplate = useCallback(
    (nextValue: string | null) => {
      const nextPath = !nextValue || nextValue === NO_TEMPLATE_VALUE ? null : nextValue;
      setSelectedTemplatePath(nextPath);
      // Cancel any in-flight generation for the previous template choice.
      generateRequestIdRef.current += 1;
      setIsGenerating(false);
      setGenerateError(null);

      const nextTemplate = nextPath
        ? (templates.find((entry) => entry.path === nextPath) ?? null)
        : null;
      const canReplaceWithoutLoss =
        body.trim().length === 0 ||
        (lastAppliedRawTemplateRef.current !== null && body === lastAppliedRawTemplateRef.current);

      if (canReplaceWithoutLoss) {
        setBody(nextTemplate?.content ?? "");
        lastAppliedRawTemplateRef.current = nextTemplate?.content ?? null;
        bodyEditVersionRef.current += 1;
        setPendingTemplatePath(null);
        return;
      }

      setPendingTemplatePath(nextTemplate ? nextTemplate.path : null);
    },
    [body, templates],
  );

  const handleApplyPendingTemplate = useCallback(() => {
    if (!pendingTemplate) return;
    generateRequestIdRef.current += 1;
    setIsGenerating(false);
    setBody(pendingTemplate.content);
    lastAppliedRawTemplateRef.current = pendingTemplate.content;
    bodyEditVersionRef.current += 1;
    setPendingTemplatePath(null);
  }, [pendingTemplate]);

  const handleDraftChange = useCallback(
    (checked: boolean) => {
      draftTouchedRef.current = true;
      setDraft(checked);
      setRememberedDraft(checked);
    },
    [setRememberedDraft],
  );

  const canSubmit =
    !isPreparing &&
    !isSubmitting &&
    prepared !== null &&
    prepared.existingPr === null &&
    title.trim().length > 0;

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !prepared) {
      return;
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      return;
    }
    // Cancel any late background draft response before creating the PR.
    generateRequestIdRef.current += 1;
    setIsGenerating(false);
    setIsSubmitting(true);
    setSubmitError(null);
    setRememberedDraft(draft);

    const result = await onSubmit({
      title: trimmedTitle,
      body,
      draft,
      baseBranch: prepared.baseBranch,
      featureBranch: createsBranch,
      ...(prepared.expectedBranch ? { expectedBranch: prepared.expectedBranch } : {}),
      ...(prepared.expectedHeadSha ? { expectedHeadSha: prepared.expectedHeadSha } : {}),
    });
    // A push or pull request that fails after its new branch was made leaves the
    // checkout on that branch, at the same commit. Trying again goes on from there.
    const moved =
      !result.ok && prepared.expectedBranch && prepared.expectedBranch !== prepared.headBranch
        ? await prepareDraftAsync({ featureBranch: false }).then(
            (next) =>
              next.expectedBranch !== prepared.expectedBranch &&
              next.expectedHeadSha === prepared.expectedHeadSha
                ? { ...next, baseBranch: prepared.baseBranch }
                : null,
            () => null,
          )
        : null;
    if (!openRef.current) {
      return;
    }
    setIsSubmitting(false);
    if (result.ok) {
      onOpenChange(false);
      return;
    }
    if (moved) {
      setPrepared(moved);
      setBranchAlreadyCreated(true);
    }
    setSubmitError(result.error);
  }, [
    body,
    canSubmit,
    createsBranch,
    draft,
    onOpenChange,
    onSubmit,
    prepareDraftAsync,
    prepared,
    setRememberedDraft,
    title,
  ]);

  const handleOpenExisting = useCallback(() => {
    const existing = prepared?.existingPr;
    if (!existing) return;
    onOpenChange(false);
    if (onOpenExistingPr) {
      onOpenExistingPr({ number: existing.number, url: existing.url });
    } else {
      openExternalUrl(existing.url);
    }
  }, [onOpenChange, onOpenExistingPr, prepared?.existingPr]);

  const existingPr = prepared?.existingPr ?? null;
  const willCreateFeatureBranch =
    createsBranch && prepared !== null && prepared.expectedBranch !== prepared.headBranch;
  const submitLabel = isSubmitting
    ? `Creating ${shortLabel}...`
    : draft
      ? `Create draft ${shortLabel}`
      : `Create ${shortLabel}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSubmitting) {
          onOpenChange(nextOpen);
        }
      }}
    >
      <DialogPopup className="max-w-2xl" data-testid="create-pr-dialog">
        <DialogHeader>
          <DialogTitle>Create {singular}</DialogTitle>
          <DialogDescription>
            Review the title, description, and target branch before opening on{" "}
            {presentation.providerName}.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <form
            id="create-pr-dialog-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            {isPreparing ? (
              <div className="grid gap-3" data-testid="create-pr-dialog-loading">
                <Skeleton className="h-11 w-full rounded-lg" />
                <Skeleton className="h-9 w-full rounded-lg" />
                <Skeleton className="h-44 w-full rounded-lg" />
              </div>
            ) : prepareError ? (
              <div className="surface-group grid gap-2.5 p-3.5 text-xs">
                <p className="font-medium text-foreground">Could not prepare this {singular}.</p>
                <p className="text-muted-foreground">{prepareError}</p>
                <div>
                  <Button type="button" variant="outline" size="xs" onClick={runPrepare}>
                    Retry
                  </Button>
                </div>
              </div>
            ) : existingPr ? (
              <div
                className="surface-group grid gap-3 p-4 text-sm"
                data-testid="create-pr-dialog-existing"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <presentation.Icon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium text-foreground">
                    An open {singular} already exists for this {refNoun}
                  </span>
                </div>
                <p className="font-mono text-xs text-muted-foreground">
                  #{existingPr.number} {existingPr.title}
                </p>
                <div>
                  <Button type="button" size="sm" onClick={handleOpenExisting}>
                    <ExternalLinkIcon className="size-3.5" />
                    Open {shortLabel} #{existingPr.number}
                  </Button>
                </div>
              </div>
            ) : prepared ? (
              <>
                <div className="surface-group grid gap-1.5 px-3 py-2.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <presentation.Icon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {prepared.repository ?? presentation.providerName}
                      </span>
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
                      <GitBranchIcon aria-hidden className="size-3 shrink-0" />
                      <span className="max-w-48 truncate text-foreground">
                        {prepared.headBranch}
                      </span>
                      {willCreateFeatureBranch ? (
                        <span className="shrink-0 font-sans text-[11px] text-muted-foreground">
                          (new {refNoun})
                        </span>
                      ) : null}
                      <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
                      <span className="max-w-36 truncate text-foreground">
                        {prepared.baseBranch}
                      </span>
                    </span>
                  </div>
                  {willCreateFeatureBranch ? (
                    <p className="text-xs text-muted-foreground">
                      Will create {refNoun} <span className="font-mono">{prepared.headBranch}</span>{" "}
                      and push local commits before opening.
                    </p>
                  ) : prepared.needsPush ? (
                    <p className="text-xs text-muted-foreground">
                      Will push local commits to the remote {refNoun} before opening.
                    </p>
                  ) : null}
                </div>

                {templates.length > 0 ? (
                  <div className="grid gap-1.5">
                    <span className="text-xs font-medium text-foreground">Template</span>
                    <Select
                      value={selectedTemplatePath ?? NO_TEMPLATE_VALUE}
                      onValueChange={handleSelectTemplate}
                      disabled={isSubmitting}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label="Template"
                        data-testid="create-pr-template-select"
                      >
                        <SelectValue>
                          {selectedTemplate ? selectedTemplate.name : "No template"}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={NO_TEMPLATE_VALUE}>No template</SelectItem>
                        {templates.map((template) => (
                          <SelectItem key={template.path} value={template.path}>
                            {template.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    {pendingTemplate ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
                        <span>Current description was kept.</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          data-testid="create-pr-apply-template"
                          onClick={handleApplyPendingTemplate}
                        >
                          Apply template
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <LabeledField label="Title">
                  <Input
                    size="sm"
                    value={title}
                    disabled={isSubmitting}
                    placeholder={`Summarize this ${singular}`}
                    data-testid="create-pr-title-input"
                    onChange={(event) => {
                      titleEditVersionRef.current += 1;
                      setTitle(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
                        event.preventDefault();
                        void handleSubmit();
                      }
                    }}
                  />
                </LabeledField>

                <div className="grid gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      Description{" "}
                      <span className="font-normal text-muted-foreground">(optional)</span>
                    </span>
                    <div className="flex items-center gap-2">
                      {isGenerating ? (
                        <span
                          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
                          data-testid="create-pr-generating-status"
                        >
                          <Spinner className="size-3" />
                          Drafting...
                        </span>
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={isGenerating || isSubmitting}
                        data-testid="create-pr-regenerate"
                        onClick={() =>
                          runGenerate({
                            preparedDraft: prepared,
                            templatePath: selectedTemplatePath,
                          })
                        }
                      >
                        {isGenerating ? (
                          <RefreshCwIcon className="size-3 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <SparklesIcon className="size-3" />
                        )}
                        Regenerate
                      </Button>
                      <SegmentedControl
                        size="sm"
                        value={bodyMode}
                        onValueChange={setBodyMode}
                        aria-label="Description mode"
                      >
                        <SegmentedControlItem value="write">Write</SegmentedControlItem>
                        <SegmentedControlItem value="preview">Preview</SegmentedControlItem>
                      </SegmentedControl>
                    </div>
                  </div>

                  {bodyMode === "write" ? (
                    <Textarea
                      size="sm"
                      rows={9}
                      className="min-h-44 max-h-72 font-mono text-xs"
                      value={body}
                      disabled={isSubmitting}
                      placeholder="Describe the changes, context, and how you tested them..."
                      aria-label="Description"
                      data-testid="create-pr-body-input"
                      onChange={(event) => {
                        bodyEditVersionRef.current += 1;
                        setPendingTemplatePath(null);
                        setBody(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        if (
                          (event.metaKey || event.ctrlKey) &&
                          event.key === "Enter" &&
                          canSubmit
                        ) {
                          event.preventDefault();
                          void handleSubmit();
                        }
                      }}
                    />
                  ) : (
                    <div
                      className={cn("surface-group min-h-44 max-h-72 overflow-y-auto px-3 py-2.5")}
                      data-testid="create-pr-body-preview"
                    >
                      {body.trim().length === 0 ? (
                        <p className="text-xs text-muted-foreground">Nothing to preview.</p>
                      ) : (
                        <ChatMarkdown
                          text={body}
                          cwd={cwd}
                          environmentId={environmentId}
                          html="github"
                        />
                      )}
                    </div>
                  )}

                  {generateError ? (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="create-pr-generate-error"
                    >
                      Could not draft automatically ({generateError}). Edit the fields above and
                      submit when ready.
                    </p>
                  ) : null}
                </div>

                {submitError ? (
                  <p
                    role="alert"
                    className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
                    data-testid="create-pr-submit-error"
                  >
                    {submitError}
                  </p>
                ) : null}
              </>
            ) : null}
          </form>
        </DialogPanel>

        <DialogFooter className="sm:items-center">
          {!existingPr && !prepareError ? (
            <label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-foreground sm:mr-auto">
              <Checkbox
                checked={draft}
                disabled={isPreparing || isSubmitting}
                data-testid="create-pr-draft-checkbox"
                onCheckedChange={(checked) => handleDraftChange(checked === true)}
              />
              <span>Create as draft</span>
            </label>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSubmitting}
            onClick={() => onOpenChange(false)}
          >
            {existingPr ? "Close" : "Cancel"}
          </Button>
          {!existingPr ? (
            <Button
              type="submit"
              form="create-pr-dialog-form"
              size="sm"
              disabled={!canSubmit}
              data-testid="create-pr-submit"
            >
              {submitLabel}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

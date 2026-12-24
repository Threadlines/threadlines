import type { CiWorkflow, CiWorkflowInput } from "@threadlines/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";

import {
  ciDispatchMutationOptions,
  ciErrorReason,
  ciErrorText,
  ciWorkflowsQueryOptions,
  isCiSignInError,
} from "../../lib/ciReactQuery";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "../ui/empty";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import type { CiRepositoryEntry, CiSource } from "./ci.logic";
import { CiRefPicker } from "./CiRefPicker";
import { CiSignIn } from "./CiSignIn";
import { CI_CHEVRON_CLASS, CI_FOLD_CLASS, CI_TIME_CLASS, CiAge } from "./ciPresentation";
import {
  ciDispatchInputs,
  ciFormErrors,
  ciInputLabel,
  ciStartConfirmation,
  ciFormValuesLike,
  isCiSelectInput,
  splitCiWorkflows,
  type CiFormValues,
} from "./ciWorkflowForm.logic";

/** A second press this soon after the first is the same press: a double tap, or a held key. */
const SAME_PRESS_MS = 600;
const NEVER_RAN: ReadonlyMap<string, string> = new Map();

/** How to make something here startable. */
const HOW_TO_ADD: Partial<Record<CiRepositoryEntry["provider"], string>> = {
  github: " Add a workflow_dispatch trigger to a workflow file.",
  gitea: " Add a workflow_dispatch trigger to a workflow file.",
  gitlab: " Add a .gitlab-ci.yml file.",
  bitbucket: " Add a custom pipeline to bitbucket-pipelines.yml.",
  "azure-devops": " Create or enable a pipeline in Azure DevOps.",
};

interface CiStart {
  readonly workflow: CiWorkflow;
  readonly ref: string;
  readonly inputs: Record<string, string>;
}

export interface CiStartWith {
  readonly repositoryKey: string;
  readonly workflowId: string;
  readonly title: string;
}

/** The workflows a repository lets people start, each opening on a form of its own inputs. */
export function CiWorkflowsPanel({
  repositories,
  repositoryLabels,
  initialRepositoryKey,
  startWith,
  lastRunAt,
  onStarted,
}: {
  readonly repositories: readonly CiRepositoryEntry[];
  readonly repositoryLabels: ReadonlyMap<string, string>;
  readonly initialRepositoryKey: string | null;
  /** The run to start another one like: its workflow's form is open from the start. */
  readonly startWith: CiStartWith | null;
  /** When each workflow last ran as far as the page has read, by repository and then by its id. */
  readonly lastRunAt: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `runId` is null when the host did not say which run it became. */
  readonly onStarted: (input: {
    readonly repository: CiRepositoryEntry;
    readonly workflowName: string;
    readonly runId: string | null;
  }) => void;
}) {
  const [pickedKey, setPickedKey] = useState(initialRepositoryKey);
  const repository =
    repositories.length === 1
      ? repositories[0]!
      : (repositories.find((entry) => entry.key === pickedKey) ?? null);
  return (
    <div className="flex flex-col gap-4">
      {repositories.length > 1 ? (
        <Field className="max-w-xs gap-1.5">
          <FieldLabel>Project</FieldLabel>
          <Select
            value={repository?.key ?? null}
            onValueChange={(value) => {
              if (typeof value === "string") setPickedKey(value);
            }}
          >
            <SelectTrigger data-testid="ci-start-project">
              <SelectValue>
                {repository ? repositoryLabels.get(repository.key) : "Choose a project"}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {repositories.map((entry) => (
                <SelectItem key={entry.key} value={entry.key}>
                  {repositoryLabels.get(entry.key)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      ) : null}
      {repository ? (
        <RepositoryWorkflows
          key={repository.key}
          repository={repository}
          startWith={startWith?.repositoryKey === repository.key ? startWith : null}
          lastRunAt={lastRunAt.get(repository.key) ?? NEVER_RAN}
          onStarted={onStarted}
        />
      ) : null}
    </div>
  );
}

function RepositoryWorkflows({
  repository,
  startWith,
  lastRunAt,
  onStarted,
}: Pick<Parameters<typeof CiWorkflowsPanel>[0], "startWith" | "onStarted"> & {
  readonly repository: CiRepositoryEntry;
  readonly lastRunAt: ReadonlyMap<string, string>;
}) {
  const queryClient = useQueryClient();
  const workflows = useQuery(ciWorkflowsQueryOptions(repository));
  const dispatch = useMutation(ciDispatchMutationOptions(queryClient));
  // Set before anything renders again, so a second press finds it whatever React has drawn.
  const isStarting = useRef(false);

  if (workflows.isPending) {
    return (
      <div role="status" aria-label="Loading workflows" className="flex flex-col gap-5 py-3">
        <Skeleton className="h-3 w-2/5 rounded-full" />
        <Skeleton className="h-3 w-1/2 rounded-full" />
        <Skeleton className="h-3 w-1/3 rounded-full" />
      </div>
    );
  }
  if (workflows.data === undefined) {
    if (isCiSignInError(workflows.error)) {
      return <CiSignIn error={workflows.error} provider={repository.provider} />;
    }
    return (
      <Empty>
        <EmptyHeader>
          <EmptyDescription>{ciErrorText(workflows.error)}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={() => void workflows.refetch()}>
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    );
  }
  const { access, source } = workflows.data;
  if (!access.canWrite || workflows.data.workflows.length === 0) {
    return (
      <p className="py-3 text-sm text-muted-foreground">
        {access.canWrite
          ? `No workflow here can run manually.${HOW_TO_ADD[repository.provider] ?? ""}`
          : "You need write access to this repository to start its workflows."}
      </p>
    );
  }

  const start = ({ workflow, ref, inputs }: CiStart) => {
    if (isStarting.current) return;
    isStarting.current = true;
    dispatch.mutate(
      { source, dispatch: { workflowId: workflow.id, ref, inputs } },
      {
        onSuccess: ({ runId }) => onStarted({ repository, workflowName: workflow.name, runId }),
        onSettled: () => {
          isStarting.current = false;
        },
      },
    );
  };
  return (
    <WorkflowList
      workflows={workflows.data.workflows}
      source={source}
      defaultBranch={access.defaultBranch}
      startWith={startWith}
      lastRunAt={lastRunAt}
      startingId={dispatch.isPending ? dispatch.variables.dispatch.workflowId : null}
      failure={
        dispatch.isError
          ? { workflowId: dispatch.variables.dispatch.workflowId, error: dispatch.error }
          : null
      }
      onStart={start}
      onEdit={() => {
        // Takes back an error. One still on its way must keep its answer.
        if (!isStarting.current) dispatch.reset();
      }}
    />
  );
}

function WorkflowList({
  workflows,
  source,
  defaultBranch,
  startWith,
  lastRunAt,
  startingId,
  failure,
  onStart,
  onEdit,
}: {
  readonly workflows: readonly CiWorkflow[];
  readonly source: CiSource;
  readonly defaultBranch: string;
  readonly startWith: CiStartWith | null;
  readonly lastRunAt: ReadonlyMap<string, string>;
  readonly startingId: string | null;
  readonly failure: { readonly workflowId: string; readonly error: unknown } | null;
  readonly onStart: (start: CiStart) => void;
  readonly onEdit: () => void;
}) {
  // Sorted once: a run that starts meanwhile must not move the rows under the pointer.
  const [{ listed, more }] = useState(() => splitCiWorkflows(workflows, lastRunAt));
  const [openId, setOpenId] = useState<string | null>(
    workflows.find((workflow) => workflow.id === startWith?.workflowId)?.id ??
      (listed.length === 1 ? listed[0]!.id : null),
  );
  const [showsMore, setShowsMore] = useState(more.some((workflow) => workflow.id === openId));
  const renderWorkflow = (workflow: CiWorkflow) => {
    const open = openId === workflow.id;
    const ranAt = lastRunAt.get(workflow.id);
    return (
      <div key={workflow.id}>
        <button
          type="button"
          className="-mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-start gap-2.5 rounded-md px-2 py-2.5 text-left transition-colors hover:bg-muted focus-ring disabled:pointer-events-none"
          aria-expanded={open}
          // The form holds what is being sent, so it stays until the host answers.
          disabled={startingId !== null}
          onClick={() => {
            onEdit();
            setOpenId(open ? null : workflow.id);
          }}
        >
          <span className="flex h-5 items-center text-muted-foreground">
            <ChevronRightIcon aria-hidden className={cn(CI_CHEVRON_CLASS, open && "rotate-90")} />
          </span>
          <span className="min-w-0 flex-1 text-sm wrap-anywhere">{workflow.name}</span>
          {ranAt === undefined ? null : (
            <span className={CI_TIME_CLASS}>
              <span className="sr-only">Last run </span>
              <CiAge environmentId={source.environmentId} at={ranAt} />
            </span>
          )}
        </button>
        {open ? (
          <WorkflowForm
            workflow={workflow}
            title={workflow.id === startWith?.workflowId ? startWith.title : null}
            source={source}
            defaultBranch={defaultBranch}
            isStarting={startingId === workflow.id}
            error={failure?.workflowId === workflow.id ? failure.error : null}
            onStart={onStart}
            onEdit={onEdit}
          />
        ) : null}
      </div>
    );
  };
  return (
    <div className="flex flex-col divide-y divide-border/50">
      {listed.map(renderWorkflow)}
      {more.length > 0 ? (
        <div>
          <button
            type="button"
            className={CI_FOLD_CLASS}
            aria-expanded={showsMore}
            onClick={() => setShowsMore(!showsMore)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(CI_CHEVRON_CLASS, showsMore && "rotate-90")}
            />
            {more.length} more
          </button>
          {showsMore ? (
            <div className="flex flex-col divide-y divide-border/50">
              {more.map(renderWorkflow)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function WorkflowForm({
  workflow,
  title,
  source,
  defaultBranch,
  isStarting,
  error,
  onStart,
  onEdit,
}: {
  readonly workflow: CiWorkflow;
  /** An earlier run's, when this starts another one like it. */
  readonly title: string | null;
  readonly source: CiSource;
  readonly defaultBranch: string;
  readonly isStarting: boolean;
  readonly error: unknown;
  readonly onStart: (start: CiStart) => void;
  readonly onEdit: () => void;
}) {
  const [values, setValues] = useState<CiFormValues>(() => ciFormValuesLike(workflow, title));
  const [ref, setRef] = useState(defaultBranch);
  const [showsErrors, setShowsErrors] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const pressedAt = useRef(Number.NEGATIVE_INFINITY);
  const form = useRef<HTMLFormElement>(null);

  const errors = ciFormErrors(workflow, values);
  const confirmation = ciStartConfirmation(workflow, values);
  const change = (apply: () => void) => {
    apply();
    setIsConfirming(false);
    onEdit();
  };

  const submit = () => {
    const now = performance.now();
    const isSamePress = now - pressedAt.current < SAME_PRESS_MS;
    pressedAt.current = now;
    if (isSamePress || isStarting) return;
    if (Object.keys(errors).length > 0) {
      setShowsErrors(true);
      // The marks are drawn by then.
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(),
      );
      return;
    }
    if (confirmation !== null && !isConfirming) {
      setIsConfirming(true);
      return;
    }
    onStart({ workflow, ref, inputs: ciDispatchInputs(workflow, values) });
  };

  return (
    <form
      ref={form}
      noValidate
      className="flex flex-col items-start gap-4 pt-2.5 pb-5 pl-6.5"
      aria-label={workflow.name}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {workflow.inputs.map((input) => (
        <WorkflowInputField
          key={input.name}
          input={input}
          value={values[input.name] ?? ""}
          error={showsErrors ? (errors[input.name] ?? null) : null}
          onChange={(value) => change(() => setValues({ ...values, [input.name]: value }))}
        />
      ))}
      <Field className="w-full max-w-xs gap-1.5">
        <FieldLabel>Branch or tag</FieldLabel>
        <CiRefPicker
          source={source}
          defaultBranch={defaultBranch}
          value={ref}
          onChange={(next) => change(() => setRef(next))}
        />
      </Field>
      {isConfirming && confirmation !== null ? (
        <p role="alert" className="text-xs wrap-anywhere text-warning-foreground">
          {confirmation.text}
        </p>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-xs wrap-anywhere text-destructive-foreground">
          {ciErrorReason(error) === null
            ? "No answer came back, so the workflow may have started. Check the run list before trying again."
            : ciErrorText(error)}
        </p>
      )}
      <Button
        type="submit"
        size="sm"
        className="max-w-full"
        disabled={isStarting}
        data-testid="ci-start"
      >
        <span className="truncate">
          {isStarting
            ? "Starting…"
            : isConfirming && confirmation !== null
              ? confirmation.button
              : `Run on ${ref}`}
        </span>
      </Button>
    </form>
  );
}

function FieldNote({
  isError = false,
  children,
}: {
  readonly isError?: boolean;
  readonly children: string;
}) {
  return (
    <FieldDescription className={cn("wrap-anywhere", isError && "text-destructive-foreground")}>
      {children}
    </FieldDescription>
  );
}

function WorkflowInputField({
  input,
  value,
  error,
  onChange,
}: {
  readonly input: CiWorkflowInput;
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: string) => void;
}) {
  const { label, hint } = ciInputLabel(input);
  const emptyLabel = input.required ? "Choose one" : "None";
  const notes = (
    <>
      {hint === null ? null : <FieldNote>{hint}</FieldNote>}
      {error === null ? null : <FieldNote isError>{error}</FieldNote>}
    </>
  );
  if (input.type === "boolean") {
    return (
      <Field className="flex-row gap-2.5">
        <Checkbox
          checked={value === "true"}
          onCheckedChange={(checked) => onChange(String(checked))}
        />
        <div className="flex min-w-0 flex-col gap-1 pt-px">
          <FieldLabel className="cursor-pointer">{label}</FieldLabel>
          {notes}
        </div>
      </Field>
    );
  }
  return (
    <Field className="w-full max-w-xs gap-1.5">
      <FieldLabel>
        {label}
        {input.required || isCiSelectInput(input) ? null : (
          <span className="font-normal text-muted-foreground">(optional)</span>
        )}
      </FieldLabel>
      {isCiSelectInput(input) ? (
        <Select
          value={value}
          onValueChange={(next) => {
            if (typeof next === "string") onChange(next);
          }}
        >
          <SelectTrigger aria-invalid={error !== null || undefined}>
            <SelectValue>{value === "" ? emptyLabel : value}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {(input.required || input.options.includes("")
              ? input.options
              : ["", ...input.options]
            ).map((option) => (
              <SelectItem key={option} value={option}>
                {option === "" ? emptyLabel : option}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <Input
          value={value}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          {...(input.type === "number" ? { inputMode: "decimal" as const } : {})}
          aria-invalid={error !== null || undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {notes}
    </Field>
  );
}

"use client";

import { ArrowLeftIcon, FolderIcon } from "lucide-react";
import { useId, type FormEvent } from "react";

import { editorLabel } from "../../editorLabels";
import { cn } from "../../lib/utils";
import { GitIcon } from "../Icons";
import { JujutsuIcon } from "../ToolIcons";
import { Button } from "../ui/button";
import { CommandTitle } from "../ui/command";
import { Input } from "../ui/input";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Switch } from "../ui/switch";

export type NewProjectVcsKind = "git" | "jj";

interface NewProjectStepProps {
  readonly name: string;
  readonly location: string;
  readonly locationPlaceholder: string;
  readonly initializeGit: boolean;
  readonly vcsKind?: NewProjectVcsKind;
  readonly canUseJujutsu?: boolean;
  /** The computer has no Git, so there is no repository to set up. */
  readonly gitMissing?: boolean;
  readonly previewPath: string | null;
  readonly validationError: string | null;
  readonly submitError: string | null;
  readonly existingFolderName: string | null;
  readonly alreadyAddedProjectName: string | null;
  readonly environmentLabel: string | null;
  readonly canGoBack: boolean;
  readonly canPickLocationFromFileManager: boolean;
  readonly isPickingLocationFromFileManager: boolean;
  readonly isSubmitting: boolean;
  readonly onNameChange: (nextName: string) => void;
  readonly onLocationChange: (nextLocation: string) => void;
  readonly onInitializeGitChange: (nextValue: boolean) => void;
  readonly onVcsKindChange?: (nextKind: NewProjectVcsKind) => void;
  readonly onBrowseLocation: () => void;
  readonly onPickLocationFromFileManager: () => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

/**
 * First-class "New project" form inside Add project: lets the user name a
 * project, pick its parent location, and optionally initialize Git without
 * editing raw filesystem paths.
 */
export function NewProjectStep(props: NewProjectStepProps) {
  const nameInputId = useId();
  const locationInputId = useId();
  const gitSwitchId = useId();

  const trimmedName = props.name.trim();
  const trimmedLocation = props.location.trim();
  const hasExistingFolder =
    props.alreadyAddedProjectName !== null || props.existingFolderName !== null;
  const canSubmit =
    trimmedName.length > 0 &&
    trimmedLocation.length > 0 &&
    props.validationError === null &&
    !props.isSubmitting;

  const submitLabel = props.isSubmitting
    ? hasExistingFolder
      ? "Opening…"
      : "Creating…"
    : props.alreadyAddedProjectName !== null
      ? "Open project"
      : props.existingFolderName !== null
        ? "Open folder"
        : "Create project";

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    props.onSubmit();
  }

  return (
    <form
      className="flex min-h-0 flex-col"
      data-testid="add-project-new-form"
      onSubmit={handleFormSubmit}
    >
      <div className="flex items-center gap-1 px-4 pt-3">
        {props.canGoBack ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="-ms-1.5 text-muted-foreground hover:text-foreground"
            aria-label="Back"
            onClick={props.onBack}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <CommandTitle className="px-0 pt-0" title="Add project" step="New project" />
      </div>

      <div className="flex flex-col gap-3.5 px-4 pt-3.5 pb-4">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={nameInputId}
            className="select-none text-[12.5px] font-medium text-foreground"
          >
            Project name
          </label>
          <Input
            id={nameInputId}
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="my-app"
            value={props.name}
            aria-invalid={props.validationError !== null || undefined}
            disabled={props.isSubmitting}
            onChange={(event) => props.onNameChange(event.target.value)}
          />
          {props.validationError ? (
            <p
              role="alert"
              className="text-[12px] leading-4.5 text-destructive-foreground"
              data-testid="new-project-validation-error"
            >
              {props.validationError}
            </p>
          ) : props.alreadyAddedProjectName ? (
            <p className="text-[12px] leading-4.5 text-warning-foreground">
              {props.alreadyAddedProjectName} is already in Threadlines. Continuing will open it.
            </p>
          ) : props.existingFolderName ? (
            <p className="text-[12px] leading-4.5 text-warning-foreground">
              A folder named {props.existingFolderName} already exists here. Continuing will open
              it.
            </p>
          ) : props.previewPath ? (
            <p
              className="truncate font-mono text-[11.5px] leading-4 text-muted-foreground"
              data-testid="new-project-path-preview"
            >
              {props.previewPath}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={locationInputId}
            className="select-none text-[12.5px] font-medium text-foreground"
          >
            Location
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={locationInputId}
              className="min-w-0 flex-1 font-mono text-[12.5px]"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={props.locationPlaceholder}
              value={props.location}
              aria-invalid={props.submitError !== null || undefined}
              disabled={props.isSubmitting}
              onChange={(event) => props.onLocationChange(event.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              disabled={props.isSubmitting}
              onClick={props.onBrowseLocation}
            >
              <FolderIcon className="size-3.5" />
              <span>Browse</span>
            </Button>
          </div>
          {props.submitError ? (
            <p
              role="alert"
              className="text-[12px] leading-4.5 wrap-anywhere text-destructive-foreground"
              data-testid="new-project-submit-error"
            >
              {props.submitError}
            </p>
          ) : null}
        </div>

        {!hasExistingFolder ? (
          <div className="surface-group flex flex-col gap-2.5 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <label
                htmlFor={gitSwitchId}
                className={cn(
                  "flex min-w-0 flex-1 select-none flex-col gap-0.5",
                  !props.gitMissing && "cursor-pointer",
                )}
              >
                <span className="text-[13px] font-medium leading-4.5 text-foreground">
                  {props.canUseJujutsu ? "Initialize repository" : "Initialize Git repository"}
                </span>
                <span className="text-[12px] leading-4.5 text-muted-foreground">
                  {props.gitMissing
                    ? "Git isn't installed on this computer. You can create the project without it and add Git later."
                    : "Enables turn diffs, checkpoints, and publishing."}
                </span>
              </label>
              <Switch
                id={gitSwitchId}
                checked={props.initializeGit && !props.gitMissing}
                disabled={props.isSubmitting || props.gitMissing === true}
                onCheckedChange={(checked) => props.onInitializeGitChange(checked === true)}
              />
            </div>
            {props.canUseJujutsu &&
            !props.gitMissing &&
            props.initializeGit &&
            props.onVcsKindChange ? (
              <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-2">
                <span className="select-none text-[12px] text-muted-foreground">
                  Version control
                </span>
                <SegmentedControl<NewProjectVcsKind>
                  aria-label="Version control system"
                  size="sm"
                  value={props.vcsKind ?? "git"}
                  disabled={props.isSubmitting}
                  onValueChange={props.onVcsKindChange}
                >
                  <SegmentedControlItem value="git">
                    <GitIcon className="size-3" aria-hidden />
                    <span>Git</span>
                  </SegmentedControlItem>
                  <SegmentedControlItem value="jj">
                    <JujutsuIcon className="size-3" aria-hidden />
                    <span>Jujutsu</span>
                  </SegmentedControlItem>
                </SegmentedControl>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/60 px-4 py-3">
        <div className="min-w-0 flex-1">
          {props.canPickLocationFromFileManager ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-ms-2 text-muted-foreground hover:text-foreground"
              disabled={props.isSubmitting || props.isPickingLocationFromFileManager}
              onClick={props.onPickLocationFromFileManager}
            >
              {`Choose in ${editorLabel("file-manager")}`}
            </Button>
          ) : props.environmentLabel ? (
            <span className="block truncate text-[12px] text-muted-foreground">
              On {props.environmentLabel}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={props.isSubmitting}
            onClick={props.onCancel}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="default"
            size="sm"
            data-testid="new-project-submit"
            disabled={!canSubmit}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}

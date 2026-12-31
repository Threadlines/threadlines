/**
 * The start screen once an agent is ready: which project, and the first
 * message. Sending starts the thread, and only then does a listed folder become
 * a project: nobody gets one for a folder they only looked at.
 *
 * @module StartWork
 */
import { Radio } from "@base-ui/react/radio";
import type { EnvironmentId, FirstChatSuggestion, RecentAgentFolder } from "@threadlines/contracts";
import {
  ArrowUpIcon,
  CheckIcon,
  FolderOpenIcon,
  LoaderIcon,
  MessagesSquareIcon,
  PlusIcon,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useId, useRef } from "react";

import { composerSendShortcutsEnabled } from "../../composerSendShortcuts";
import { cn } from "../../lib/utils";
import { useGitStatus } from "../../lib/gitStatusState";
import type { Project } from "../../types";
import { ComposerSendButton } from "../chat/ComposerSendButton";
import { COMPOSER_SURFACE_CLASS_NAME } from "../chat/composerSurface";
import { starterPrompts, useIsEmptyProject } from "../chat/firstChat";
import { ProviderGlyph } from "../chat/ProviderInstanceIcon";
import { ProjectFavicon, ProjectLetter } from "../ProjectFavicon";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { RadioGroup } from "../ui/radio-group";
import type { StartProject } from "./agentSetup.logic";
import { type StartRun, StartRunControls } from "./StartRunControls";

/** The choice of General chat, beside the projects' own keys (which are paths). */
export const WITHOUT_PROJECT = "without-project";

/** How the thread starts: a suggestion, the user's own words, or an empty chat. */
export type FirstMessage =
  | { readonly kind: "suggestion"; readonly id: FirstChatSuggestion; readonly text: string }
  | { readonly kind: "typed"; readonly text: string }
  | { readonly kind: "none" };

const HISTORY_AGENT_NAMES: Record<RecentAgentFolder["agent"], string> = {
  claudeAgent: "Claude",
  codex: "Codex",
};

function SectionLabel({
  children,
  id,
  className,
}: {
  children: ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <h2
      id={id}
      className={cn(
        "px-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground",
        className,
      )}
    >
      {children}
    </h2>
  );
}

/** One choice of project: a radio button drawn as a tile. */
function ProjectTile({
  value,
  icon,
  name,
  detail,
  title,
}: {
  readonly value: string;
  readonly icon: ReactNode;
  readonly name: string;
  readonly detail: ReactNode;
  readonly title?: string | undefined;
}) {
  return (
    <Radio.Root
      value={value}
      data-testid="start-project-row"
      title={title}
      className={cn(TILE_CLASS_NAME, "group focus-ring data-disabled:opacity-64")}
    >
      <TileContent icon={icon} name={name} detail={detail} />
    </Radio.Root>
  );
}

// Picked is the app's neutral fill, and hover is a different one.
const TILE_CLASS_NAME =
  "relative flex min-h-15 min-w-0 cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left surface-group transition-colors not-data-checked:hover:bg-control-active/50 data-checked:bg-control-active";

function TileContent({
  icon,
  name,
  detail,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  readonly detail: ReactNode;
}) {
  return (
    <>
      <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-[18px]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1 text-[13.5px] font-medium text-foreground">
          <span className="truncate">{name}</span>
          <CheckIcon
            aria-hidden
            className="hidden size-3.5 shrink-0 text-primary-readable group-data-checked:block"
          />
        </span>
        <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">{detail}</span>
      </span>
    </>
  );
}

/** The project's own icon. A folder that isn't a project yet is never read for one. */
function ProjectIcon({ project }: { readonly project: StartProject<Project> }) {
  const className = "size-7 rounded-md text-[13px]";
  return project.project ? (
    <ProjectFavicon
      environmentId={project.project.environmentId}
      cwd={project.path}
      name={project.name}
      className={className}
    />
  ) : (
    <ProjectLetter cwd={project.path} name={project.name} className={className} />
  );
}

/** A path cut at its start: a tile is narrow, and the end is what tells two folders apart. */
function PathEnd({ path }: { readonly path: string }) {
  return (
    <span className="block truncate text-left [direction:rtl]">
      <bdi dir="ltr">{path}</bdi>
    </span>
  );
}

function projectDetail(
  project: StartProject<Project>,
  projects: ReadonlyArray<StartProject<Project>>,
): ReactNode {
  // Two folders of the same name are only told apart by where they are.
  if (projects.some((other) => other !== project && other.name === project.name)) {
    return <PathEnd path={project.path} />;
  }
  if (project.from === "launch_folder") return "Current folder";
  if (project.history) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <ProviderGlyph
          instanceId={null}
          driverKind={project.history.agent}
          className="size-3 shrink-0"
        />
        <span className="sr-only">Used with {HISTORY_AGENT_NAMES[project.history.agent]}, </span>
        <span className="truncate">
          <RelativeTimeLabel at={project.history.lastUsedAt} />
        </span>
      </span>
    );
  }
  return <PathEnd path={project.path} />;
}

export function StartWork({
  environmentId,
  projects,
  choice,
  onChoose,
  onOpenFolder,
  onNewProject,
  run,
  blockedReason,
  prompt,
  onPromptChange,
  starting,
  onStart,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<StartProject<Project>>;
  /** A project's key, {@link WITHOUT_PROJECT}, or null with nothing to choose from yet. */
  readonly choice: string | null;
  readonly onChoose: (choice: string) => void;
  readonly onOpenFolder: (event: MouseEvent<HTMLElement>) => void;
  readonly onNewProject: (event: MouseEvent<HTMLElement>) => void;
  readonly run: StartRun;
  /** Why nothing can be sent yet. */
  readonly blockedReason: string | null;
  readonly prompt: string;
  readonly onPromptChange: (prompt: string) => void;
  readonly starting: FirstMessage | null;
  readonly onStart: (message: FirstMessage) => void;
}) {
  const projectLabelId = useId();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const isBusy = starting !== null;
  // A folder that only comes from an agent's history is never read before it is
  // started. A project already, or one picked on this screen, may be.
  const chosen = projects.find((project) => project.key === choice) ?? null;
  const readableCwd =
    chosen !== null && (chosen.project !== null || chosen.from === "picked")
      ? (chosen.project?.cwd ?? chosen.path)
      : null;
  const readableEnvironmentId = chosen?.project?.environmentId ?? environmentId;
  const gitStatus = useGitStatus({
    environmentId: readableEnvironmentId,
    cwd: readableCwd,
    localOnly: true,
  });
  const mayHaveRepository = readableCwd === null || gitStatus.data?.isRepo === true;
  const isEmpty = useIsEmptyProject(readableEnvironmentId, readableCwd);

  if (choice === null) {
    return (
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <Button onClick={onOpenFolder}>
          <FolderOpenIcon aria-hidden />
          Open a folder
        </Button>
        <Button variant="outline" onClick={onNewProject}>
          New project
        </Button>
        <Button
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => onChoose(WITHOUT_PROJECT)}
        >
          Start without a project
        </Button>
      </div>
    );
  }

  const hasWords = prompt.trim().length > 0;
  const canStart = !isBusy && blockedReason === null;
  const sendTyped = () => {
    if (canStart && hasWords) onStart({ kind: "typed", text: prompt.trim() });
  };
  const tileCount = projects.length + 2;
  return (
    <>
      <section className="mt-6">
        <div className="mb-2 flex items-end justify-between gap-3">
          <SectionLabel id={projectLabelId}>Project</SectionLabel>
          <Button
            size="xs"
            variant="ghost"
            className="-my-1 text-muted-foreground hover:text-foreground"
            disabled={isBusy}
            onClick={onNewProject}
          >
            <PlusIcon aria-hidden />
            New project
          </Button>
        </div>
        <div className={cn("grid grid-cols-2 gap-2", tileCount !== 4 && "sm:grid-cols-3")}>
          <RadioGroup
            aria-labelledby={projectLabelId}
            className="contents"
            value={choice}
            disabled={isBusy}
            onValueChange={(value) => onChoose(String(value))}
          >
            {projects.map((project) => (
              <ProjectTile
                key={project.key}
                value={project.key}
                icon={<ProjectIcon project={project} />}
                name={project.name}
                detail={projectDetail(project, projects)}
                title={project.path}
              />
            ))}
            <ProjectTile
              value={WITHOUT_PROJECT}
              icon={<MessagesSquareIcon aria-hidden />}
              name="General chat"
              detail="No folder"
            />
          </RadioGroup>
          <button
            type="button"
            className={cn(
              TILE_CLASS_NAME,
              "focus-ring disabled:pointer-events-none disabled:opacity-64",
            )}
            disabled={isBusy}
            onClick={onOpenFolder}
          >
            <TileContent
              icon={<FolderOpenIcon aria-hidden />}
              name="Open a folder"
              detail="Any project"
            />
          </button>
        </div>
      </section>

      <section className="mt-7">
        <SectionLabel className="mb-2">First message</SectionLabel>
        <div className="flex flex-wrap gap-2" data-testid="start-suggestions">
          {starterPrompts(choice === WITHOUT_PROJECT, mayHaveRepository, isEmpty).map(
            ({ id, text }) => (
              <Button
                key={id}
                size="sm"
                variant="outline"
                className="max-w-full"
                // Someone who began to write is not asking for a suggestion.
                disabled={!canStart || hasWords}
                onClick={() => onStart({ kind: "suggestion", id, text })}
              >
                <span className="truncate">{text}</span>
                {starting?.kind === "suggestion" && starting.id === id ? (
                  <LoaderIcon className="animate-spin" aria-hidden />
                ) : (
                  <ArrowUpIcon aria-hidden />
                )}
              </Button>
            ),
          )}
        </div>
        <div className={cn(COMPOSER_SURFACE_CLASS_NAME, "mt-2.5 border-border")}>
          {/* The chat composer's text, edges and row, so the words look the same once sent. */}
          <textarea
            ref={promptRef}
            className="field-sizing-content block max-h-50 min-h-16 w-full resize-none bg-transparent px-3 pt-3.5 pb-2 text-[16px] leading-relaxed text-foreground outline-none placeholder:not-italic disabled:opacity-64 sm:min-h-23.5 sm:px-4 sm:pt-4 sm:text-[14px]"
            aria-label="Your first message"
            placeholder="Or write your own"
            value={prompt}
            disabled={isBusy}
            onChange={(event) => onPromptChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || !composerSendShortcutsEnabled()) {
                return;
              }
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              sendTyped();
            }}
          />
          <div className="flex min-w-0 items-center gap-1.5 px-2.5 pb-2.5 sm:px-3 sm:pb-3">
            <div
              role="group"
              aria-label="Agent"
              inert={isBusy}
              className={cn(
                "group/composer-left @container/composer-left -m-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                isBusy && "opacity-64",
              )}
            >
              <StartRunControls run={run} focusPrompt={() => promptRef.current?.focus()} />
            </div>
            <ComposerSendButton
              type="button"
              data-testid="start-send"
              aria-label={
                blockedReason ?? (starting?.kind === "typed" ? "Sending" : "Send message")
              }
              isBusy={starting?.kind === "typed"}
              disabled={!canStart || !hasWords}
              onClick={sendTyped}
            />
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pl-1">
          <p className="text-[12.5px] text-muted-foreground" aria-live="polite">
            {/* The agent can change by itself, with the project or a sign-out. */}
            <span className="sr-only">Agent: {run.agent.displayName}. </span>
            {blockedReason ?? "Nothing runs until you send."}
          </p>
          <Button
            size="xs"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground"
            data-testid="start-open"
            disabled={!canStart || hasWords}
            onClick={() => onStart({ kind: "none" })}
          >
            {starting?.kind === "none" ? <LoaderIcon className="animate-spin" aria-hidden /> : null}
            {choice === WITHOUT_PROJECT ? "Open an empty chat" : "Open an empty thread"}
          </Button>
        </div>
      </section>
    </>
  );
}

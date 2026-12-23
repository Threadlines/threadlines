/**
 * The start screen once an agent is ready: which project, and the first
 * message. Sending starts the thread, and only then does a listed folder become
 * a project: nobody gets one for a folder they only looked at.
 *
 * @module StartWork
 */
import type {
  FirstChatSuggestion,
  ProviderInstanceId,
  RecentAgentFolder,
} from "@threadlines/contracts";
import {
  ArrowUpIcon,
  FolderIcon,
  FolderOpenIcon,
  LoaderIcon,
  MessagesSquareIcon,
  PlusIcon,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useId } from "react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import type { Project } from "../../types";
import { starterPrompts } from "../chat/firstChat";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectInlineTrigger, SelectItem, SelectPopup, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import type { StartProject } from "./agentSetup.logic";

/** The choice of General chat, beside the projects' own keys (which are paths). */
export const WITHOUT_PROJECT = "without-project";

/** How the thread starts: a suggestion, the user's own words, or an empty chat. */
export type FirstMessage =
  | { readonly kind: "suggestion"; readonly id: FirstChatSuggestion; readonly text: string }
  | { readonly kind: "typed"; readonly text: string }
  | { readonly kind: "none" };

type StartAgent = Pick<ProviderInstanceEntry, "instanceId" | "displayName">;

const HISTORY_AGENT_NAMES: Record<RecentAgentFolder["agent"], string> = {
  claudeAgent: "Claude",
  codex: "Codex",
};

function SectionLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2
      id={id}
      className="mb-2 px-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground"
    >
      {children}
    </h2>
  );
}

function ProjectRow({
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
    <label data-group-row="" data-testid="start-project-row" title={title} className="block">
      <span className="flex min-h-13 cursor-pointer items-center gap-3 rounded-[inherit] px-3.5 py-2.5 transition-colors hover:bg-foreground/[0.03]">
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-foreground">{name}</span>
          <span className="mt-0.5 block truncate text-[12.5px] text-muted-foreground">
            {detail}
          </span>
        </span>
        <Radio value={value} />
      </span>
    </label>
  );
}

function projectDetail(
  project: StartProject<Project>,
  projects: ReadonlyArray<StartProject<Project>>,
): ReactNode {
  // Two folders of the same name are only told apart by where they are.
  if (projects.some((other) => other !== project && other.name === project.name)) {
    return project.path;
  }
  if (project.from === "launch_folder") return "Where you started Threadlines";
  if (project.history) {
    return (
      <>
        Used with {HISTORY_AGENT_NAMES[project.history.agent]},{" "}
        <RelativeTimeLabel at={project.history.lastUsedAt} />
      </>
    );
  }
  return project.path;
}

export function StartWork({
  projects,
  choice,
  onChoose,
  onOpenFolder,
  onNewProject,
  agents,
  agent,
  onChooseAgent,
  blockedReason,
  prompt,
  onPromptChange,
  starting,
  onStart,
}: {
  readonly projects: ReadonlyArray<StartProject<Project>>;
  /** A project's key, {@link WITHOUT_PROJECT}, or null with nothing to choose from yet. */
  readonly choice: string | null;
  readonly onChoose: (choice: string) => void;
  readonly onOpenFolder: (event: MouseEvent<HTMLElement>) => void;
  readonly onNewProject: (event: MouseEvent<HTMLElement>) => void;
  /** Every ready agent; the choice shows only when there is one to make. */
  readonly agents: ReadonlyArray<StartAgent>;
  readonly agent: StartAgent;
  readonly onChooseAgent: (instanceId: ProviderInstanceId) => void;
  /** Why nothing can be sent yet. */
  readonly blockedReason: string | null;
  readonly prompt: string;
  readonly onPromptChange: (prompt: string) => void;
  readonly starting: FirstMessage | null;
  readonly onStart: (message: FirstMessage) => void;
}) {
  const projectLabelId = useId();
  const isBusy = starting !== null;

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
  return (
    <>
      <section className="mt-6">
        <SectionLabel id={projectLabelId}>Project</SectionLabel>
        <RadioGroup
          aria-labelledby={projectLabelId}
          className="gap-0"
          value={choice}
          disabled={isBusy}
          onValueChange={(value) => onChoose(String(value))}
        >
          {projects.map((project) => (
            <ProjectRow
              key={project.key}
              value={project.key}
              icon={<FolderIcon aria-hidden />}
              name={project.name}
              detail={projectDetail(project, projects)}
              title={project.path}
            />
          ))}
          <ProjectRow
            value={WITHOUT_PROJECT}
            icon={<MessagesSquareIcon aria-hidden />}
            name="General chat"
            detail="Chat without a project folder"
          />
        </RadioGroup>
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={isBusy} onClick={onOpenFolder}>
            <FolderOpenIcon aria-hidden />
            Open a folder
          </Button>
          <Button size="sm" variant="outline" disabled={isBusy} onClick={onNewProject}>
            <PlusIcon aria-hidden />
            New project
          </Button>
        </div>
      </section>

      <section className="mt-7">
        <SectionLabel>First message</SectionLabel>
        <div className="flex flex-wrap gap-2" data-testid="start-suggestions">
          {starterPrompts(choice === WITHOUT_PROJECT).map(({ id, text }) => (
            <Button
              key={id}
              size="sm"
              variant="outline"
              // Someone who began to write is not asking for a suggestion.
              disabled={!canStart || hasWords}
              onClick={() => onStart({ kind: "suggestion", id, text })}
            >
              {text}
              {starting?.kind === "suggestion" && starting.id === id ? (
                <LoaderIcon className="animate-spin" aria-hidden />
              ) : (
                <ArrowUpIcon aria-hidden />
              )}
            </Button>
          ))}
        </div>
        <Textarea
          className="mt-2.5"
          aria-label="Your first message"
          placeholder="Or write your own"
          value={prompt}
          disabled={isBusy}
          onChange={(event) => onPromptChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            sendTyped();
          }}
        />
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2.5">
          <p className="min-w-48 flex-1 text-[12.5px] text-muted-foreground" aria-live="polite">
            Agent:{" "}
            {agents.length > 1 ? (
              <Select
                value={agent.instanceId}
                disabled={isBusy}
                onValueChange={(value) => {
                  if (value !== null) onChooseAgent(value);
                }}
              >
                <SelectInlineTrigger aria-label="Agent" className="leading-tight">
                  <SelectValue>{agent.displayName}</SelectValue>
                </SelectInlineTrigger>
                <SelectPopup alignItemWithTrigger={false} matchTriggerWidth={false}>
                  {agents.map(({ instanceId, displayName }) => (
                    <SelectItem key={instanceId} value={instanceId}>
                      {displayName}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              agent.displayName
            )}
            . {blockedReason ?? "Nothing runs until you send."}
          </p>
          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              data-testid="start-open"
              disabled={!canStart || hasWords}
              onClick={() => onStart({ kind: "none" })}
            >
              {starting?.kind === "none" ? (
                <LoaderIcon className="animate-spin" aria-hidden />
              ) : null}
              {choice === WITHOUT_PROJECT ? "Open an empty chat" : "Open an empty thread"}
            </Button>
            <Button data-testid="start-send" disabled={!canStart || !hasWords} onClick={sendTyped}>
              {starting?.kind === "typed" ? (
                <LoaderIcon className="animate-spin" aria-hidden />
              ) : null}
              Send
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}

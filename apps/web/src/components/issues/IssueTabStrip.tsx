/**
 * Open issues shown as a strip of rounded-top tabs beside the list, matching
 * PullRequestTabStrip so both source control surfaces share one tab rhythm.
 */
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import { XIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { cn } from "../../lib/utils";
import { moveBetweenTabs } from "../ui/page-tabs";
import { MINI_HORIZONTAL_SCROLLBAR_CLASS, ScrollArea } from "../ui/scroll-area";
import { TooltipWrapper } from "../ui/tooltip";
import { formatIssueDisplayKey, issueBadgeTone } from "./issues.logic";
import type { IssueTab } from "./issueTabsStore";

const DEFAULT_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "dev.azure.com"]);

function issueTabLabel(tab: IssueTab): string {
  const key = formatIssueDisplayKey(tab);
  if (tab.provider === "jira") {
    return tab.account ? `${tab.host} ${key} (${tab.account})` : `${tab.host} ${key}`;
  }
  const host = canonicalSourceControlHost(tab.host);
  const base =
    host && !DEFAULT_HOSTS.has(host)
      ? `${host}/${tab.container} ${key}`
      : `${tab.container} ${key}`;
  return tab.account ? `${base} (${tab.account})` : base;
}

const REVEAL_ON_TAB_HOVER_OR_FOCUS =
  "group-hover/issue-tab:opacity-100 group-has-[:focus-visible]/issue-tab:opacity-100";

export function issueTabButtonId(id: string): string {
  return `issue-tab-${id}`;
}

export function IssueTabStrip({
  tabs,
  activeId,
  panelId,
  onSelect,
  onClose,
}: {
  readonly tabs: readonly IssueTab[];
  readonly activeId: string | null;
  readonly panelId: string;
  readonly onSelect: (tab: IssueTab) => void;
  readonly onClose: (tab: IssueTab) => void;
}) {
  const list = useRef<HTMLDivElement | null>(null);
  const focusActiveTab = useRef(false);

  useEffect(() => {
    const active = activeId
      ? list.current?.querySelector<HTMLElement>(
          `[data-issue-tab="${CSS.escape(activeId)}"] [role="tab"]`,
        )
      : null;
    active?.scrollIntoView({ inline: "nearest", block: "nearest" });
    if (focusActiveTab.current && active) {
      focusActiveTab.current = false;
      active.focus();
    }
  }, [activeId]);

  if (tabs.length === 0) {
    return null;
  }

  return (
    <div className="shrink-0 border-b border-border" data-testid="issue-tab-strip">
      <div className="flex h-9 items-stretch px-1.5 pt-1.5">
        <ScrollArea
          scrollFade="x-end"
          observeContentResize
          horizontalWheelScroll
          contentClassName="h-full"
          className={cn("min-w-0 flex-1 self-stretch", MINI_HORIZONTAL_SCROLLBAR_CLASS)}
        >
          <div
            ref={list}
            role="tablist"
            aria-label="Open issues"
            className="flex h-full w-max items-stretch gap-px"
          >
            {tabs.map((tab) => (
              <IssueTabStripItem
                key={tab.id}
                tab={tab}
                active={tab.id === activeId}
                panelId={panelId}
                onSelect={() => onSelect(tab)}
                onClose={(fromKeyboard) => {
                  focusActiveTab.current = fromKeyboard;
                  onClose(tab);
                }}
              />
            ))}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}

function IssueTabStripItem({
  tab,
  active,
  panelId,
  onSelect,
  onClose,
}: {
  readonly tab: IssueTab;
  readonly active: boolean;
  readonly panelId: string;
  readonly onSelect: () => void;
  readonly onClose: (fromKeyboard: boolean) => void;
}) {
  const tone = issueBadgeTone(tab.state, tab.stateReason);
  const label = issueTabLabel(tab);
  return (
    <TooltipWrapper side="bottom" tooltip={label}>
      <div
        role="presentation"
        data-issue-tab={tab.id}
        data-active={active ? "true" : undefined}
        className={cn(
          "group/issue-tab relative flex shrink-0 items-center rounded-t-md pr-5.5 pl-1.5 text-xs",
          active
            ? "bg-background text-foreground"
            : "bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          onClose(false);
        }}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
        }}
      >
        <button
          type="button"
          role="tab"
          id={issueTabButtonId(tab.id)}
          aria-selected={active}
          aria-controls={panelId}
          tabIndex={active ? 0 : -1}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 py-1 focus-ring"
          onClick={onSelect}
          onKeyDown={moveBetweenTabs}
        >
          <span className={cn("flex size-3 shrink-0 items-center justify-center", tone.className)}>
            <tone.Icon aria-hidden className="size-3" />
          </span>
          <span aria-hidden className="font-mono whitespace-nowrap tabular-nums">
            {formatIssueDisplayKey(tab)}
          </span>
          <span className="sr-only">{`${label} ${tone.label}`}</span>
        </button>
        <button
          type="button"
          aria-label={`Close ${label}`}
          data-testid="issue-tab-close"
          tabIndex={active ? 0 : -1}
          className={cn(
            "absolute top-1/2 right-1 inline-flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded transition-[opacity,background-color,color] hover:bg-foreground/10 hover:text-foreground focus-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']",
            active
              ? "bg-background"
              : cn("bg-muted/50 can-hover:opacity-0", REVEAL_ON_TAB_HOVER_OR_FOCUS),
            "focus-visible:opacity-100",
          )}
          onClick={(event) => onClose(event.detail === 0)}
        >
          <XIcon aria-hidden className="size-3" />
        </button>
      </div>
    </TooltipWrapper>
  );
}

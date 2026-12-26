import type { ProjectCheckSuggestion } from "@threadlines/contracts";
import { CircleQuestionMarkIcon, SquareTerminalIcon } from "lucide-react";
import { useId, useState } from "react";

import { stripTerminalControlSequences } from "../../lib/terminalText";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  type AgentCheck,
  agentChecksResult,
  agentChecksTitle,
  agentCheckWords,
  checkToSave,
} from "./agentChecks.logic";
import {
  FailedGlyph,
  PassedGlyph,
  ReceiptRow,
  ROW_BUTTON_CLASS,
  ROW_CLASS,
  RowChevron,
  RowOutput,
  TONE_CLASS,
} from "./ReceiptRow";

/** Turns a command an agent ran into a check of the project. */
export interface SaveCheckActions {
  /** The commands that are checks already. */
  readonly saved: ReadonlyArray<string>;
  /** Where the project's checks run. */
  readonly root: string | undefined;
  readonly onSave: (check: ProjectCheckSuggestion) => void;
}

interface AgentChecksProps {
  readonly checks: ReadonlyArray<AgentCheck>;
  readonly agentName: string | null;
  readonly save: SaveCheckActions | null;
}

function VerdictGlyph({ verdict }: Pick<AgentCheck, "verdict">) {
  if (verdict === "passed") return <PassedGlyph />;
  if (verdict === "failed") return <FailedGlyph />;
  return <CircleQuestionMarkIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />;
}

function AgentCheckRow({
  check,
  save,
  startsOpen,
}: Pick<AgentChecksProps, "save"> & {
  readonly check: AgentCheck;
  readonly startsOpen: boolean;
}) {
  const words = agentCheckWords(check);
  const output = stripTerminalControlSequences(check.output ?? "").trim();
  const offered = save === null ? null : checkToSave(check, save.root);
  const canSave = offered !== null && save?.saved.includes(offered.command) === false;
  return (
    <ReceiptRow
      data-agent-check={check.id}
      data-agent-check-verdict={check.verdict}
      glyph={<VerdictGlyph verdict={check.verdict} />}
      name={words.name}
      command={words.command}
      result={words.text}
      tone={words.tone}
      startsOpen={startsOpen}
      detail={
        <>
          {words.command === check.command ? null : (
            <p className="mb-1.5 max-h-24 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap text-muted-foreground">
              {check.command}
            </p>
          )}
          <RowOutput output={output} text={words.detail} />
          {canSave ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="mt-2"
              data-scroll-anchor-ignore
              onClick={() => save?.onSave(offered)}
            >
              Save as a check
            </Button>
          ) : null}
        </>
      }
    />
  );
}

/** "Claude also ran 3 checks": one line that opens to what the agent ran
 *  itself, apart from the checks Threadlines ran. */
export function AgentChecks({
  checks,
  agentName,
  save,
  besideReceipt,
}: AgentChecksProps & { readonly besideReceipt: boolean }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const result = agentChecksResult(checks);
  return (
    <div
      data-agent-checks="true"
      data-open-fold={open ? "header" : undefined}
      className={cn(besideReceipt && "border-t border-group-divider")}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        data-scroll-anchor-ignore
        onClick={() => setOpen(!open)}
        className={cn(ROW_CLASS, ROW_BUTTON_CLASS)}
      >
        <SquareTerminalIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 truncate text-foreground">
          {agentChecksTitle({ agentName, count: checks.length, besideReceipt })}
        </span>
        <span className={cn("whitespace-nowrap", TONE_CLASS[result.tone])}>{result.text}</span>
        <RowChevron open={open} />
      </button>
      {open ? (
        <div id={listId}>
          {checks.map((check) => (
            <AgentCheckRow
              key={check.id}
              check={check}
              save={save}
              startsOpen={checks.length === 1}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The same line on a card of its own, for a turn without a receipt. */
export function AgentChecksCard(props: AgentChecksProps) {
  return (
    <section
      aria-label="Checks the agent ran"
      className="@container mt-2 overflow-hidden surface-group text-xs"
      data-agent-checks-card="true"
    >
      <AgentChecks {...props} besideReceipt={false} />
    </section>
  );
}

/**
 * The start screen's drawing: each agent's logo with its own thread, all of
 * them gathering into the one place the work starts. It shows what is true on
 * this computer. An agent that is here has its logo lit, and one that is ready
 * has its thread in its color too, drawn the moment it reports in.
 *
 * The threads draw once and then hold still. The live node they meet in is the
 * screen's one moving thing, and only once there is an agent to work with.
 *
 * @module AgentThreads
 */
import type { ProviderDriverKind } from "@threadlines/contracts";
import type { CSSProperties } from "react";

import { cn } from "../../lib/utils";
import { GraphNodeHalo } from "../ui/threadline";
import { agentFound, type SetupAgent } from "./agentSetup.logic";

/**
 * The agents from the middle outwards, taking a side in turn, with the color
 * the app already gives each. A fixed order, so no logo moves when an agent is
 * found.
 */
const THREADS: ReadonlyArray<readonly [driver: string, color: string]> = [
  ["claudeAgent", "var(--provider-claude)"],
  ["codex", "var(--provider-codex)"],
  ["opencode", "var(--provider-opencode)"],
  ["cursor", "var(--provider-grok)"],
  ["antigravity", "var(--provider-antigravity)"],
  ["fx", "var(--provider-fx)"],
  ["muse", "var(--provider-muse)"],
  ["pi", "var(--provider-pi)"],
];

interface Layout {
  readonly width: number;
  readonly height: number;
  /** How far each pair of logos sits from the middle, inner pair first. */
  readonly offsets: ReadonlyArray<number>;
  /** The height of each pair's logos. */
  readonly logoY: ReadonlyArray<number>;
  readonly logoSize: number;
  /** Where the inner pair's threads leave the vertical, and the level they cross at. */
  readonly bendY: number;
  readonly crossY: number;
  /** The space between two threads that run side by side. */
  readonly strand: number;
}

/** Beside the heading, the threads passing under it. */
const WIDE: Layout = {
  width: 880,
  height: 184,
  offsets: [252, 308, 364, 420],
  logoY: [62, 32, 70, 40],
  logoSize: 22,
  bendY: 96,
  crossY: 124,
  strand: 7,
};

/** Above the heading, where there is no room beside it. */
const NARROW: Layout = {
  width: 280,
  height: 96,
  offsets: [18, 54, 90, 126],
  logoY: [12, 12, 12, 12],
  logoSize: 18,
  bendY: 30,
  crossY: 48,
  strand: 6,
};

const NODE_RADIUS = 3.5;

function threadPath(layout: Layout, index: number): { x: number; y: number; path: string } {
  const pair = Math.floor(index / 2);
  const side = index % 2 === 0 ? -1 : 1;
  const middle = layout.width / 2;
  const x = middle + side * layout.offsets[pair]!;
  const y = layout.logoY[pair]!;
  const start = y + layout.logoSize / 2 + 7;
  // Each pair runs a strand lower than the one inside it, so no two cross.
  const bendY = layout.bendY + pair * layout.strand * 0.6;
  const crossY = layout.crossY + pair * layout.strand;
  const end = layout.height - NODE_RADIUS * 2;
  return {
    x,
    y,
    path: `M ${x} ${start} V ${bendY} C ${x} ${crossY} ${middle} ${crossY} ${middle} ${end}`,
  };
}

interface AgentThreadsProps {
  readonly agents: ReadonlyArray<SetupAgent>;
  /** The kinds with an account that can work now, a second account included. */
  readonly ready: ReadonlySet<ProviderDriverKind>;
  /** Lights every logo: nothing is installed yet, and these are the ones to pick from. */
  readonly offersAll: boolean;
}

function Threads({
  agents,
  ready,
  offersAll,
  layout,
  className,
}: AgentThreadsProps & { readonly layout: Layout; readonly className: string }) {
  const threads = THREADS.flatMap(([driver, color], index) => {
    const agent = agents.find(({ driverKind }) => driverKind === driver);
    if (!agent) return [];
    const isReady = ready.has(agent.driverKind);
    const isLit = isReady || offersAll || agentFound(agent);
    return [{ agent, color, isReady, isLit, ...threadPath(layout, index) }];
  });
  const isLive = ready.size > 0;
  const nodeY = layout.height - NODE_RADIUS;
  return (
    <div
      aria-hidden="true"
      data-testid="agent-threads"
      className={cn("pointer-events-none shrink-0", className)}
      style={{ width: layout.width, height: layout.height }}
    >
      <svg
        className="absolute inset-0 overflow-visible"
        fill="none"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        strokeLinecap="round"
      >
        {threads.map(({ agent, path }) => (
          <path key={agent.driverKind} d={path} stroke="var(--border)" strokeWidth={1} />
        ))}
        {threads.map(({ agent, color, isReady, path }, index) =>
          isReady ? (
            <path
              key={agent.driverKind}
              className="no-thread-line"
              d={path}
              pathLength={1}
              stroke={color}
              strokeWidth={1.75}
              style={{ "--no-thread-delay": `${index * 70}ms` } as CSSProperties}
            />
          ) : null,
        )}
        <circle
          className={cn(
            "transition-colors duration-500",
            isLive ? "text-primary-graph" : "text-muted-foreground",
          )}
          cx={layout.width / 2}
          cy={nodeY}
          r={NODE_RADIUS}
          fill="currentColor"
        />
      </svg>
      {isLive ? (
        <GraphNodeHalo animation="no-thread-halo" cx={layout.width / 2} cy={nodeY} r={5} />
      ) : null}
      {threads.map(({ agent, isReady, isLit, x, y }) => {
        const Logo = agent.definition.icon;
        return (
          <span
            key={agent.driverKind}
            data-agent={agent.driverKind}
            data-ready={isReady}
            className={cn(
              "absolute flex -translate-1/2 items-center justify-center transition-[opacity,filter] duration-500",
              // One quiet shape, whatever the logo's own colors.
              !isLit && "opacity-30 brightness-0 dark:invert",
            )}
            style={{ left: x, top: y, width: layout.logoSize, height: layout.logoSize }}
          >
            <Logo className="size-full" />
          </span>
        );
      })}
    </div>
  );
}

export function AgentThreads(props: AgentThreadsProps) {
  return (
    <>
      <Threads
        {...props}
        layout={WIDE}
        className="absolute bottom-0 left-1/2 -translate-x-1/2 @max-[55rem]:hidden"
      />
      <Threads {...props} layout={NARROW} className="relative mx-auto mb-3 @min-[55rem]:hidden" />
    </>
  );
}

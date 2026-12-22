import { useLocation, useNavigate } from "@tanstack/react-router";
import { EllipsisIcon, LayersIcon, PlusIcon } from "lucide-react";
import { type MouseEvent, type ReactNode, useCallback } from "react";

import {
  cancelPendingRelayJoin,
  useSavedEnvironmentRegistryStore,
} from "../../environments/runtime";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { useLatestMoveBatches } from "../../moveBatchProgress";
import { useTouchHoldMenu } from "../../hooks/useTouchHoldMenu";
import { cn } from "../../lib/utils";
import { connectComputer } from "../disconnectComputer";
import { openConnectComputerDialog } from "../settings/connections/JoinComputerDialog";
import { AttentionCounts } from "../sidebar/AttentionCounts";
import { ChromeIconButton, ChromeTooltip } from "../sidebar/ChromeIconButton";
import { DestinationListHeader } from "../sidebar/DestinationListHeader";
import { Button } from "../ui/button";
import { SidebarContent, useCloseSidebarSheet } from "../ui/sidebar";
import { describeComputerLocation, type FleetComputer } from "./fleet.logic";
import { FLEET_CONNECTION_DOT_CLASS, FLEET_GLYPH_ICONS } from "./FleetGraph";
import {
  FLEET_DEVICE_ENTRY_STATUS,
  fleetEntryRoute,
  fleetPathEntryKey,
  isFleetDeviceEntry,
} from "./fleetLinks.logic";
import { useFleetPageStore } from "./fleetPageStore";
import { ComputerFreeSpace } from "./storage/ComputerFreeSpace";
import { useFleetComputerMenu } from "./useFleetComputerMenu";

/** Where a menu opens: the pointer, in the window. */
type MenuPosition = { readonly x: number; readonly y: number };

function ComputerRow({
  testId,
  selected,
  icon,
  title,
  meta,
  storage,
  needsYou,
  working,
  onSelect,
  onMenu,
  action,
}: {
  readonly testId: string;
  readonly selected: boolean;
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta: string | null;
  /** Its free space, on computers this app connects to. */
  readonly storage?: ReactNode;
  readonly needsYou: number;
  readonly working: number;
  readonly onSelect: () => void;
  /**
   * The computer's menu: right-click, a held finger, or the row's ⋯ (shown
   * on hover, and always on a touch screen, where it keeps its own room).
   */
  readonly onMenu?: ((position: MenuPosition) => void) | undefined;
  /**
   * A row's own action (Cancel a pairing, Connect), beside it rather than
   * inside it. It takes the ⋯ button's place; the menu still opens on
   * right-click and a held finger.
   */
  readonly action?: ReactNode;
}) {
  const handleContextMenu = useCallback(
    (event: MouseEvent) => {
      if (!onMenu) return;
      event.preventDefault();
      onMenu({ x: event.clientX, y: event.clientY });
    },
    [onMenu],
  );
  const touchHold = useTouchHoldMenu<HTMLButtonElement>({
    open: (position) => onMenu?.(position),
    onContextMenu: handleContextMenu,
  });
  return (
    <li className="group/computer-row relative">
      <button
        type="button"
        data-testid={testId}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors select-none focus-ring [-webkit-touch-callout:none]",
          selected ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent/80",
          action ? "pe-20" : onMenu ? "pointer-coarse:pe-10" : null,
        )}
        onClick={onSelect}
        {...touchHold}
      >
        <span className="mt-px flex size-[18px] shrink-0 items-center justify-center text-muted-foreground">
          {icon}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[13.5px] leading-[19px] font-medium text-foreground">
              {title}
            </span>
            {/* Where the ⋯ shows on hover: the counts step aside for it. */}
            <span
              className={cn(
                onMenu &&
                  !action &&
                  "pointer-fine:group-focus-within/computer-row:invisible pointer-fine:group-hover/computer-row:invisible",
              )}
            >
              <AttentionCounts needsYou={needsYou} working={working} />
            </span>
          </span>
          {meta ? (
            <span className="truncate font-mono text-[10.5px] leading-4 text-muted-foreground">
              {meta}
            </span>
          ) : null}
          {storage}
        </span>
      </button>
      {action ? (
        <span className="absolute top-1.5 right-2">{action}</span>
      ) : onMenu ? (
        <button
          type="button"
          aria-label={`More for ${title}`}
          data-testid={`${testId}-menu`}
          className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-[color,opacity] hover:text-foreground focus-ring pointer-fine:opacity-0 pointer-fine:group-focus-within/computer-row:opacity-100 pointer-fine:group-hover/computer-row:opacity-100"
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            onMenu({ x: box.left, y: box.bottom + 4 });
          }}
        >
          <EllipsisIcon aria-hidden="true" className="size-4" />
        </button>
      ) : null}
    </li>
  );
}

function ComputerGlyph({ computer }: { readonly computer: FleetComputer | null }) {
  const Glyph = FLEET_GLYPH_ICONS[computer?.glyph ?? "monitor"];
  return (
    <span className="relative inline-flex">
      <Glyph aria-hidden="true" className="size-4" />
      <span
        aria-hidden="true"
        className={cn(
          "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-sidebar",
          FLEET_CONNECTION_DOT_CLASS[computer?.connection ?? "offline"],
        )}
      />
    </span>
  );
}

/**
 * Fleet's list beside the rail: All computers (the graph page), then every
 * computer in the fleet, this one first. Each
 * row opens that computer's page. A computer still being added says so with
 * its comparison number and Cancel, and one the user disconnected offers
 * Connect. "+" connects another computer. Phones
 * and tablets stay in Settings › Connections and are not listed.
 */
export function FleetComputersList() {
  const navigate = useNavigate();
  const closeSheet = useCloseSidebarSheet();
  // On a phone the list is a sheet over the page: choosing a row closes it.
  const go = (navigateTo: () => void) => {
    closeSheet();
    navigateTo();
  };
  const openMenu = useFleetComputerMenu();
  const pathname = useLocation({ select: (location) => location.pathname });
  const nowMs = useRelativeTimeTick(30_000);
  const data = useFleetPageStore((state) => state.data);
  const savedRecords = useSavedEnvironmentRegistryStore((state) => state.byId);
  // Threads moving to a computer (Part 3c) say so on its row while they go.
  const moveBatches = useLatestMoveBatches();
  const computers = data ? [data.model.center, ...data.model.others] : [];
  const computerById = new Map(computers.map((computer) => [computer.id, computer] as const));
  const selectedKey = fleetPathEntryKey(pathname);

  return (
    <>
      <DestinationListHeader
        title="Computers"
        action={
          <ChromeIconButton
            size="titlebar"
            side="bottom"
            label="Connect to a computer"
            testId="fleet-list-connect"
            tooltip={<ChromeTooltip label="Connect to a computer" />}
            onClick={openConnectComputerDialog}
          >
            <PlusIcon aria-hidden="true" className="size-4" />
          </ChromeIconButton>
        }
      />
      <SidebarContent className="px-2 pb-3">
        <ul className="flex flex-col gap-0.5" data-testid="fleet-computers-list">
          <ComputerRow
            testId="fleet-list-all"
            selected={selectedKey === null}
            icon={<LayersIcon aria-hidden="true" className="size-4" />}
            title="All computers"
            meta={null}
            needsYou={data?.model.needsYou ?? 0}
            working={data?.model.working ?? 0}
            onSelect={() => go(() => void navigate({ to: "/fleet" }))}
          />
          {(data?.directory ?? []).map((entry) => {
            const computer = computerById.get(entry.key) ?? null;
            const record =
              entry.environmentId === null ? undefined : savedRecords[entry.environmentId];
            const relay = record?.relay && "version" in record.relay ? record.relay : null;
            const pairing = relay?.pendingRequest ?? null;
            const moveBatch =
              entry.environmentId === null ? undefined : moveBatches[entry.environmentId];
            const meta = pairing
              ? `Waiting for approval${pairing.matchNumber ? ` · ${pairing.matchNumber}` : ""}`
              : moveBatch !== undefined
                ? moveBatch
                : isFleetDeviceEntry(entry)
                  ? FLEET_DEVICE_ENTRY_STATUS[entry.kind]
                  : computer
                    ? describeComputerLocation(computer, nowMs) || null
                    : null;
            return (
              <ComputerRow
                key={entry.key}
                testId={`fleet-list-computer-${entry.key}`}
                selected={selectedKey === entry.key}
                icon={<ComputerGlyph computer={computer} />}
                title={entry.label}
                meta={meta}
                storage={
                  (entry.kind === "this" || entry.kind === "saved") &&
                  entry.environmentId !== null ? (
                    <ComputerFreeSpace environmentId={entry.environmentId} />
                  ) : null
                }
                needsYou={computer?.needsYou ?? 0}
                working={computer?.working ?? 0}
                onSelect={() => go(() => void navigate(fleetEntryRoute(entry)))}
                onMenu={
                  pairing
                    ? undefined
                    : (position) => void openMenu({ kind: "computer", entry }, position, closeSheet)
                }
                action={
                  pairing && entry.environmentId !== null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        if (entry.environmentId !== null) {
                          void cancelPendingRelayJoin(entry.environmentId);
                        }
                      }}
                    >
                      Cancel
                    </Button>
                  ) : record?.disconnectedByUser ? (
                    <Button
                      size="xs"
                      variant="outline"
                      aria-label={`Connect ${entry.label}`}
                      data-testid={`fleet-list-connect-${entry.key}`}
                      onClick={() => connectComputer(record.environmentId)}
                    >
                      Connect
                    </Button>
                  ) : undefined
                }
              />
            );
          })}
        </ul>
      </SidebarContent>
    </>
  );
}

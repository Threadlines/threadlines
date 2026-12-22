import type { LegendListRef } from "@legendapp/list/react";
import type { SideTurnId } from "@threadlines/contracts";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelineEntry } from "../../session-logic";
import { playArrivalHighlight } from "../../hooks/usePlaceArrival";
import { sideEndedAt, sideLive, type SideAnswerView } from "./sideAnswers";
import { emptySchedule, scheduleSideAnswers, type SideSchedule } from "./sideSchedule";
import { cancelSideClose, captureRise, playRise, sideSeat, targetIds } from "./sideRise";

const initial = { visible: new Set<SideTurnId>(), pending: new Set<SideTurnId>() };
export function useSideRise(
  thread: string | null,
  views: readonly SideAnswerView[],
  entries: readonly TimelineEntry[],
  list: RefObject<LegendListRef | null>,
) {
  const column = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const setFollowing = useCallback((value: boolean) => {
    following.current = value;
  }, []);
  const state = useRef<SideSchedule>(emptySchedule);
  const [display, setDisplay] = useState({ ...initial, thread });
  const [missed, setMissed] = useState<SideTurnId[]>([]);
  const scene = useRef<ReturnType<typeof captureRise> | null>(null);
  const running = useRef(new Set<() => void>());
  const [, refresh] = useState(0);
  const changed = useCallback(() => {
    queueMicrotask(() => refresh((n) => n + 1));
  }, []);
  if (display.thread !== thread) {
    setDisplay({ ...initial, thread });
    setMissed([]);
  }
  useLayoutEffect(() => {
    state.current = emptySchedule;
    if (!thread) return;
    const root = column.current;
    const active = running.current;
    const cancel = () => {
      for (const end of active) end();
      active.clear();
    };
    const visibility = () => {
      if (document.hidden) cancel();
      changed();
    };
    window.addEventListener("resize", cancel);
    document.addEventListener("visibilitychange", visibility);
    let width = root?.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!root) return;
      if (width !== root.clientWidth) cancel();
      width = root.clientWidth;
      root.style.setProperty("--side-cap", root.clientHeight / 2 + "px");
    });
    if (root) observer.observe(root);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", cancel);
      document.removeEventListener("visibilitychange", visibility);
      cancel();
      scene.current = null;
    };
  }, [thread, changed]);

  useLayoutEffect(() => {
    const root = column.current;
    if (!root) return;
    if (!views.length && !state.current.seats.size && !display.visible.size) return;
    const canHover = window.matchMedia("(hover: hover)").matches;
    // The one line the reviews fold into leaves with the last but one, so
    // keyboard focus on it holds them all, as a pointer over the box does.
    const boxHeld =
      (canHover && root.querySelector("[data-side-box]:hover") !== null) ||
      root.querySelector("[data-side-line]:focus-visible") !== null;
    const events = views
      .filter(
        (v) =>
          (v.kind === "review" || !v.askedBy) &&
          (sideLive(v) || state.current.seats.has(v.sideTurnId)),
      )
      .map((view) => {
        const seat = sideSeat(root, view.sideTurnId);
        return {
          id: view.sideTurnId,
          live: sideLive(view),
          ended: Date.parse(sideEndedAt(view)),
          held:
            boxHeld ||
            (canHover
              ? !!seat?.matches(":focus-within")
              : !!seat?.querySelector(":focus-visible")) ||
            !!seat?.querySelector('[aria-expanded="true"]'),
          streaming:
            !!view.askedBy &&
            entries.some(
              (e) =>
                e.kind === "message" &&
                e.message.role === "assistant" &&
                e.message.streaming &&
                (e.message.participantId ?? null) === view.askedBy?.participantId,
            ),
        };
      });
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const { schedule, departures } = scheduleSideAnswers(state.current, events, performance.now(), {
      hidden: document.hidden,
      reduced,
    });
    for (const [id, seat] of schedule.seats) {
      if (seat.phase === "retained" && state.current.seats.get(id)?.phase === "closing") {
        const row = sideSeat(root, id);
        if (row) cancelSideClose(row);
      }
    }
    state.current = schedule;
    if (departures.length) {
      scene.current = captureRise(root, departures, views, following.current, reduced);
    }
    const visible = new Set(schedule.seats.keys());
    const pending = new Set(
      [...visible].filter((id) => ["live", "beat"].includes(schedule.seats.get(id)!.phase)),
    );
    const same = (a: Set<SideTurnId>, b: Set<SideTurnId>) =>
      a.size === b.size && [...a].every((id) => b.has(id));
    if (departures.length || !same(display.visible, visible) || !same(display.pending, pending)) {
      setDisplay({ visible, pending, thread });
    }
    if (!Number.isFinite(schedule.wake)) return;
    const timer = setTimeout(changed, Math.max(1, Math.ceil(schedule.wake - performance.now())));
    return () => clearTimeout(timer);
  });

  useLayoutEffect(() => {
    const next = scene.current;
    if (!next || next.items.some((item) => item.mode !== "close" && display.pending.has(item.id)))
      return;
    scene.current = null;
    const active = running.current;
    const end = playRise(
      next,
      list.current,
      (ids) => setMissed((old) => [...new Set([...old, ...ids])]),
      () => active.delete(end),
    );
    active.add(end);
  }, [display, list]);

  useLayoutEffect(() => {
    const node = list.current?.getScrollableNode?.();
    if (!missed.length || !(node instanceof HTMLElement)) return;
    let frame = 0;
    const check = () => {
      const bounds = node.getBoundingClientRect();
      const seen = missed.filter((id) => {
        const view = views.find((v) => v.sideTurnId === id);
        if (!view) return true;
        const row = targetIds(view)
          .map((key) =>
            node.querySelector<HTMLElement>(`[data-timeline-row-id="${CSS.escape(key)}"]`),
          )
          .find(Boolean);
        const rect = row?.getBoundingClientRect();
        if (row && rect && rect.bottom > bounds.top && rect.top < bounds.bottom) {
          playArrivalHighlight(row);
          return true;
        }
        return node.scrollHeight - node.scrollTop - node.clientHeight <= 1;
      });
      if (seen.length) setMissed((old) => old.filter((id) => !seen.includes(id)));
    };
    const request = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    const observer = new MutationObserver(request);
    observer.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    node.addEventListener("scroll", request);
    request();
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", request);
      cancelAnimationFrame(frame);
    };
  }, [missed, list, views]);
  return {
    column,
    setFollowing,
    changed,
    ...display,
    unseen: views.filter((v) => missed.includes(v.sideTurnId)),
  };
}

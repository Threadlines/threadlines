import "../../index.css";

import { describe, expect, it } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { ThreadlinesFigure } from "../ThreadlinesFigure";
import { GraphNodeHalo, LiveNode } from "./threadline";

/** Where the circle the halo replaces would stand, drawn by the graph itself. */
function boxOf(element: Element) {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

function expectSameBox(actual: Element, expected: Element) {
  const [first, second] = [boxOf(actual), boxOf(expected)];
  for (const key of ["x", "y", "width", "height"] as const) {
    expect(first[key], key).toBeCloseTo(second[key], 1);
  }
}

/** The halo's one animation, stopped `ms` into its first pulse. */
function pulseAt(halo: Element, ms: number) {
  const [animation, ...rest] = halo.getAnimations();
  expect(rest).toEqual([]);
  animation!.pause();
  animation!.currentTime = Number(animation!.effect!.getTiming().delay) + ms;
  const { opacity, transform } = getComputedStyle(halo);
  return { opacity: Number(opacity), scale: new DOMMatrix(transform).a };
}

describe("GraphNodeHalo", () => {
  it("stands exactly on its node at fractional positions, and pulses from its center", async () => {
    const node = { cx: 120.3, cy: 47.6, r: 4.5 };
    const screen = await render(
      <div style={{ position: "relative", width: 200, height: 100 }}>
        <svg width="200" height="100" viewBox="0 0 200 100" style={{ display: "block" }}>
          <circle data-node="" {...node} />
          <circle data-grown="" {...node} r={node.r * 2.4} />
        </svg>
        <GraphNodeHalo animation="thread-halo" {...node} />
      </div>,
    );
    try {
      const find = (selector: string) => screen.container.querySelector(selector)!;
      const halo = find("[data-graph-node-halo]");
      expect(halo).toBeInstanceOf(HTMLElement);
      expect(pulseAt(halo, 0)).toEqual({ opacity: 0.5, scale: 1 });
      expectSameBox(find("[data-graph-node-halo] circle"), find("[data-node]"));
      // 40% of three seconds: grown, gone, and resting until the next pulse.
      const rest = pulseAt(halo, 1_300);
      expect(rest.opacity).toBe(0);
      expect(rest.scale).toBeCloseTo(2.4, 3);
      expectSameBox(find("[data-graph-node-halo] circle"), find("[data-grown]"));
    } finally {
      await screen.unmount();
    }
  });

  it.each([160, 233, 384])("follows the thread figure's live node at %i px wide", async (width) => {
    const screen = await render(
      <div style={{ width }}>
        <ThreadlinesFigure />
      </div>,
    );
    try {
      const halo = screen.container.querySelector("[data-graph-node-halo]")!;
      pulseAt(halo, 0);
      const ring = boxOf(halo.querySelector("circle")!);
      const node = boxOf(screen.container.querySelector('circle[cx="300"][r="3"]')!);
      expect(ring.x + ring.width / 2).toBeCloseTo(node.x + node.width / 2, 1);
      expect(ring.y + ring.height / 2).toBeCloseTo(node.y + node.height / 2, 1);
      expect(ring.width / node.width).toBeCloseTo(5 / 3, 2);
    } finally {
      await screen.unmount();
    }
  });

  it("adds nothing to how far a page a little wider than the figure scrolls", async () => {
    const screen = await render(
      <div data-pane="" style={{ width: 420, height: 400, overflowY: "auto" }}>
        <div style={{ width: 384, margin: "0 auto" }}>
          <ThreadlinesFigure />
        </div>
      </div>,
    );
    try {
      const pane = screen.container.querySelector("[data-pane]")!;
      const halo = screen.container.querySelector("[data-graph-node-halo]")!;
      expect(pulseAt(halo, 1_300).scale).toBeCloseTo(2.4, 3);
      const size = [pane.scrollWidth, pane.scrollHeight];
      halo.remove();
      // The figure's soft glow reaches past it on its own.
      expect(size).toEqual([pane.scrollWidth, pane.scrollHeight]);
    } finally {
      await screen.unmount();
    }
  });

  it("animates HTML elements only, in their own box, so the compositor can run it", async () => {
    const screen = await render(
      <div>
        <ThreadlinesFigure />
        <LiveNode />
      </div>,
    );
    try {
      const halos = [...screen.container.querySelectorAll(".no-thread-halo, .thread-halo")];
      expect(halos).toHaveLength(2);
      for (const halo of halos) {
        expect(halo).toBeInstanceOf(HTMLElement);
        expect(getComputedStyle(halo).transformBox).toBe("view-box");
        for (const frame of (halo.getAnimations()[0]!.effect as KeyframeEffect).getKeyframes()) {
          const animated = Object.keys(frame).filter(
            (key) => !["offset", "computedOffset", "easing", "composite"].includes(key),
          );
          expect(animated.toSorted()).toEqual(["opacity", "transform"]);
        }
      }
    } finally {
      await screen.unmount();
    }
  });

  it("starts its pulse only when reduced motion isn't asked for, and is unseen without it", () => {
    const rules: Array<{ selector: string; media: string | null; style: CSSStyleDeclaration }> = [];
    const visit = (list: CSSRuleList, media: string | null) => {
      for (const rule of list) {
        if (rule instanceof CSSStyleRule) {
          rules.push({ selector: rule.selectorText, media, style: rule.style });
        } else if (rule instanceof CSSMediaRule) visit(rule.cssRules, rule.conditionText);
        else if (rule instanceof CSSGroupingRule) visit(rule.cssRules, media);
      }
    };
    for (const sheet of document.styleSheets) visit(sheet.cssRules, null);
    for (const selector of [".thread-halo", ".no-thread-halo"]) {
      const own = rules.filter((rule) => rule.selector === selector);
      const animated = own.filter((rule) => rule.style.animationName !== "");
      expect(animated.map((rule) => rule.media)).toEqual([
        "(prefers-reduced-motion: no-preference)",
      ]);
      expect(own.find((rule) => rule.media === null)?.style.opacity).toBe("0");
    }
  });
});

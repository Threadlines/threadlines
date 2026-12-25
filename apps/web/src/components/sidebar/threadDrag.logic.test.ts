import { ThreadId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildInboxSections, type InboxFamilyEntry } from "../Sidebar.logic";
import { type InboxDropSpot, resolveInboxDrop } from "./threadDrag.logic";

type Entry = InboxFamilyEntry & { readonly starter: string | null; readonly under: string | null };

const entry = (
  id: string,
  options: { readonly starter?: string; readonly under?: string } = {},
): Entry => ({
  threadKey: id,
  thread: { id: ThreadId.make(id), createdAt: "2026-12-01T00:00:00.000Z", title: id },
  status: null,
  isDone: false,
  settledAt: "2026-12-01T00:00:00.000Z",
  seenAt: undefined,
  deliveredAt: null,
  wrappedByUser: false,
  starter: options.starter ?? null,
  under: options.under ?? null,
});

/**
 * release            its agent started a-flake and b-changelog,
 *   a-flake          and the user put c-design there,
 *   b-changelog      which started c-icons and d-colors
 *   c-design
 *     c-icons
 *     d-colors
 * paste
 * hero
 */
const { live: rows } = buildInboxSections({
  entries: [
    entry("release"),
    entry("a-flake", { starter: "release" }),
    entry("b-changelog", { starter: "release" }),
    entry("c-design", { under: "release" }),
    entry("c-icons", { starter: "c-design" }),
    entry("d-colors", { starter: "c-design" }),
    entry("paste"),
    entry("hero"),
  ],
  parentKeyOf: (candidate) => candidate.starter,
  placedParentKeyOf: (candidate) => candidate.under,
  inScope: () => true,
  isFamilyOpen: () => true,
  activeThreadKey: null,
  heldOpenKey: null,
  now: "2026-12-01T12:00:00.000Z",
  sortLive: (heads) => [...heads],
  sortDone: (heads) => [...heads],
});

const on = (rowKey: string, fraction = 0.5): InboxDropSpot => ({
  kind: "row",
  rowKey,
  familyKey: ["release", "paste", "hero"].includes(rowKey) ? rowKey : "release",
  fraction,
});

const drop = (
  sourceKey: string,
  spot: InboxDropSpot,
  options: { readonly peers?: readonly string[]; readonly refusal?: string } = {},
) =>
  resolveInboxDrop(sourceKey, spot, {
    rows,
    peers: options.peers ?? [],
    refusalOf: () => options.refusal ?? null,
  });

describe("where a dragged thread lands", () => {
  it("goes under the thread it is dropped on, or says why it can't", () => {
    expect(drop("paste", on("hero", 0.05))).toEqual({
      kind: "under",
      underKey: "hero",
      beforeKey: null,
      line: null,
    });
    expect(drop("paste", on("hero"), { refusal: "No." })).toEqual({
      kind: "refused",
      reason: "No.",
    });
    // Itself, and the thread it is under already.
    expect(drop("paste", on("paste"))).toBeNull();
    expect(drop("a-flake", on("release"))).toBeNull();
  });

  it("goes between the threads under one, after everything the one above it brought along", () => {
    expect(drop("paste", on("b-changelog", 0.2))).toEqual({
      kind: "under",
      underKey: "release",
      beforeKey: "b-changelog",
      line: { rowKey: "b-changelog", edge: "top" },
    });
    expect(drop("paste", on("b-changelog", 0.8))).toMatchObject({ beforeKey: "c-design" });
    const last = {
      kind: "under",
      underKey: "release",
      beforeKey: null,
      line: { rowKey: "d-colors", edge: "bottom" },
    };
    expect(drop("paste", on("c-design", 0.8))).toEqual(last);
    expect(drop("paste", on("c-icons", 0.2))).toEqual(last);
  });

  it("changes a thread's place among its own, whoever started it, and does nothing where it already is", () => {
    // Its own family never refuses it.
    const refusal = "No.";
    expect(drop("c-design", on("a-flake", 0.2), { refusal })).toMatchObject({
      underKey: "release",
      beforeKey: "a-flake",
    });
    expect(drop("d-colors", on("c-icons", 0.2), { refusal })).toMatchObject({
      underKey: "c-design",
      beforeKey: "c-icons",
    });
    expect(drop("a-flake", on("b-changelog", 0.2))).toBeNull();
    expect(drop("b-changelog", on("a-flake", 0.8))).toBeNull();
  });

  it("comes out only when it is under a thread", () => {
    expect(drop("c-icons", { kind: "out" })).toEqual({ kind: "out" });
    expect(drop("paste", { kind: "out" })).toBeNull();
  });

  it("in the custom sort, trades places at a row's edges and goes under it in the middle", () => {
    const peers = ["release", "paste", "hero"];
    expect(drop("hero", on("paste", 0.1), { peers })).toEqual({
      kind: "reorder",
      toIndex: 1,
      line: { rowKey: "paste", edge: "top" },
    });
    expect(drop("release", on("hero", 0.9), { peers })).toEqual({
      kind: "reorder",
      toIndex: 2,
      line: { rowKey: "hero", edge: "bottom" },
    });
    expect(drop("hero", on("paste", 0.5), { peers })).toMatchObject({ kind: "under" });
    // Right where it is.
    expect(drop("hero", on("paste", 0.9), { peers })).toBeNull();
    // Past a row's threads, which its own lower edge can't mean.
    const reversed = ["hero", "paste", "release"];
    expect(drop("hero", { kind: "after", familyKey: "release" }, { peers: reversed })).toEqual({
      kind: "reorder",
      toIndex: 2,
      line: { rowKey: "d-colors", edge: "bottom" },
    });
    expect(drop("hero", { kind: "after", familyKey: "release" })).toBeNull();
  });
});

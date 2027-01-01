import { EnvironmentId, MessageId, ProjectId, ThreadId, TurnId } from "@threadlines/contracts";
import { describe, expect, it } from "vitest";

import type { SidebarThreadSummary } from "../../types";
import {
  COMPLETED_PILL,
  type InboxLiveRow,
  resolveThreadStatusPill,
  type ThreadStatusPill,
} from "../Sidebar.logic";
import {
  arrangeByTurn,
  dropLostIdleRows,
  foldIdleRows,
  keepOpenTurnListed,
  lostComputersToHide,
  nextOpenTurn,
  NO_OPEN_TURN,
  partTurnsByGroup,
  startedWorkSince,
  type TurnEntry,
  turnPlacesOf,
  turnReasonWord,
  type TurnRow,
} from "./yourTurn.logic";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();

const pill = (
  label: ThreadStatusPill["label"],
  extra: Partial<ThreadStatusPill> = {},
): ThreadStatusPill => ({ label, colorClass: "", dotClass: "", pulse: false, ...extra });

function entry(
  key: string,
  status: ThreadStatusPill | null,
  options: {
    readonly endedAt?: string;
    readonly thread?: Partial<SidebarThreadSummary>;
    readonly entry?: Partial<TurnEntry>;
  } = {},
): TurnEntry {
  const endedAt = options.endedAt ?? at(0);
  return {
    threadKey: key,
    thread: {
      id: ThreadId.make(key),
      environmentId: EnvironmentId.make("environment-local"),
      projectId: ProjectId.make("project-1"),
      title: key,
      interactionMode: "default",
      session: null,
      effectiveCwd: null,
      createdAt: at(0),
      updatedAt: endedAt,
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      latestTurn: {
        turnId: TurnId.make(`turn-${key}`),
        state: "completed",
        requestedAt: at(0),
        startedAt: at(0),
        completedAt: endedAt,
        assistantMessageId: null,
      },
      branch: null,
      worktreePath: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      cumulativeDiffStat: null,
      ...options.thread,
    },
    status,
    isDone: false,
    doneAt: null,
    settledAt: endedAt,
    seenAt: undefined,
    lastVisitedAt: undefined,
    wrappedByUser: false,
    isLead: false,
    ...options.entry,
  };
}

const row = (own: TurnEntry, children: readonly TurnEntry[] = []): InboxLiveRow<TurnEntry> => ({
  entry: own,
  children,
  shownChildren: [],
  remoteChildren: [],
  shownRemoteChildren: [],
  childShortTitles: new Map(),
  wrappedParent: null,
  scopedOutParent: null,
});

const arrange = (
  rows: readonly InboxLiveRow<TurnEntry>[],
  input: Partial<Parameters<typeof arrangeByTurn>[1]> = {},
) =>
  arrangeByTurn(rows, {
    open: NO_OPEN_TURN,
    places: null,
    visits: { openKey: null, lastOpenMs: new Map() },
    ...input,
  });

/** "yours a", "working b": each row's section and thread, in drawn order. */
const drawn = (rows: readonly TurnRow<TurnEntry>[]) =>
  rows.map((item) => `${item.turn} ${item.row.entry.threadKey}`);

describe("arrangeByTurn", () => {
  it("puts what stopped an agent first in Your turn, then the longest wait, and keeps the sort below", () => {
    const rows = arrange([
      row(entry("idle-b", null)),
      row(entry("finished-late", COMPLETED_PILL, { endedAt: at(9) })),
      row(entry("working-b", pill("Working"))),
      row(entry("finished-early", COMPLETED_PILL, { endedAt: at(2) })),
      row(entry("plan", pill("Plan Ready"), { endedAt: at(8) })),
      row(entry("question", pill("Awaiting Input"), { endedAt: at(9) })),
      row(entry("working-a", pill("Continues at reset"))),
      row(entry("idle-a", null)),
    ]);
    expect(drawn(rows)).toEqual([
      "yours question",
      "yours plan",
      "yours finished-early",
      "yours finished-late",
      "working working-b",
      "working working-a",
      "idle idle-b",
      "idle idle-a",
    ]);
    expect(rows[2]!.reason).toEqual({ status: COMPLETED_PILL, since: at(2) });
    expect(rows[4]!.reason).toBeNull();
  });

  it("leads Your turn with pinned threads, whatever they wait for", () => {
    const rows = arrange([
      row(entry("question", pill("Awaiting Input"))),
      row(entry("pinned", COMPLETED_PILL, { thread: { pinnedAt: at(0) } })),
      row(entry("lead", COMPLETED_PILL, { entry: { isLead: true } })),
    ]);
    expect(drawn(rows)).toEqual(["yours lead", "yours pinned", "yours question"]);
  });

  it("counts a question asked in passing as the user's turn while the agent works on", () => {
    const status = pill("Working", { hasPendingInput: true });
    const [asked] = arrange([row(entry("asks", status))]);
    expect(asked).toMatchObject({ turn: "yours", reason: { since: null } });
    expect(turnReasonWord(asked!.reason!.status)).toBe("Question");
  });

  it("lets go of a failure the user has seen, but not of failed checks", () => {
    const session = {
      status: "error",
      orchestrationStatus: "error",
      createdAt: at(0),
      updatedAt: at(3),
    } as SidebarThreadSummary["session"];
    const failed = (key: string, lastVisitedAt: string | undefined) =>
      row(entry(key, pill("Failed"), { thread: { session }, entry: { lastVisitedAt } }));
    expect(
      drawn(
        arrange([
          failed("seen", at(5)),
          failed("unseen", undefined),
          row(entry("checks", pill("Checks Failed"), { entry: { lastVisitedAt: at(5) } })),
        ]),
      ).toSorted(),
    ).toEqual(["idle seen", "yours checks", "yours unseen"]);
  });

  it("files a family by its most pressing member", () => {
    const rows = arrange([
      row(entry("child-asks", pill("Working")), [entry("c1", pill("Pending Approval"))]),
      row(entry("child-plan", null), [entry("c2", pill("Plan Ready"))]),
      row(entry("child-blocked", null), [
        entry("c5", pill("Working")),
        entry("c6", pill("Checks Failed")),
      ]),
      row(entry("child-works", null), [entry("c3", pill("Working"))]),
      // Its result goes to the parent's agent, not to the user.
      row(entry("child-finished", null), [entry("c4", COMPLETED_PILL)]),
      // The result of one the user put there goes to nobody else.
      {
        ...row(entry("placed-finished", null), [entry("c7", COMPLETED_PILL, { endedAt: at(9) })]),
        placement: { placedKeys: new Set(["c7"]), starterKeyByKey: new Map() },
      },
    ]);
    expect(drawn(rows)).toEqual([
      "yours child-asks",
      "yours child-blocked",
      "yours child-plan",
      "yours placed-finished",
      "working child-works",
      "idle child-finished",
    ]);
    expect(rows.slice(0, 2).map((item) => item.reason?.status.label)).toEqual([
      "Pending Approval",
      "Checks Failed",
    ]);
  });

  it("times a resting parent, one that failed too, by its child longest at work", () => {
    const works = (key: string, minute: number) =>
      entry(key, pill("Working"), {
        thread: {
          latestTurn: {
            turnId: TurnId.make(`turn-${key}`),
            state: "running",
            requestedAt: at(minute),
            startedAt: at(minute),
            completedAt: null,
            assistantMessageId: null,
          },
        },
      });
    const children = [works("late", 9), works("early", 4), entry("done", null)];
    const seenFailure = entry("failed", pill("Failed"), { entry: { lastVisitedAt: at(5) } });
    expect(startedWorkSince(row(entry("rests", null), children))).toBe(at(4));
    expect(startedWorkSince(row(seenFailure, children))).toBe(at(4));
    expect(startedWorkSince(row(works("own", 1), children))).toBeUndefined();
    expect(startedWorkSince(row(entry("quiet", null)))).toBeUndefined();
  });

  it("keeps rows where they were drawn while the pointer holds them, with what is true now", () => {
    const before = arrange([
      row(entry("a", COMPLETED_PILL, { endedAt: at(1) })),
      row(entry("b", COMPLETED_PILL, { endedAt: at(2) })),
      row(entry("c", pill("Working"))),
    ]);
    const places = turnPlacesOf(before);
    const now = [
      row(entry("a", pill("Working"))),
      row(entry("b", pill("Awaiting Input"), { endedAt: at(5) })),
      row(entry("c", pill("Awaiting Input"), { endedAt: at(6) })),
      row(entry("new", COMPLETED_PILL, { endedAt: at(0) })),
    ];
    const held = arrange(now, { places });
    // One that just turned up waits, or it would push the rows below it down.
    expect(drawn(held)).toEqual(["yours a", "yours b", "working c"]);
    expect(held.map((item) => item.reason?.status.label)).toEqual([
      "Working",
      "Awaiting Input",
      undefined,
    ]);
    // One the user just opened doesn't wait.
    const open = nextOpenTurn(NO_OPEN_TURN, "new", now[3]!.entry);
    expect(drawn(arrange(now, { places, open }))).toEqual([
      "yours a",
      "yours b",
      "yours new",
      "working c",
    ]);
    expect(drawn(arrange(now))).toEqual(["yours b", "yours c", "yours new", "working a"]);
  });
});

describe("partTurnsByGroup", () => {
  it("runs a computer's rows together inside each section, in the given order", () => {
    const on = (computer: string, key: string, status: ThreadStatusPill | null, minute: number) =>
      row(
        entry(key, status, {
          endedAt: at(minute),
          thread: { environmentId: EnvironmentId.make(computer) },
        }),
      );
    const rows = arrange([
      on("windows", "win-asks", pill("Awaiting Input"), 5),
      on("mac", "mac-done", COMPLETED_PILL, 1),
      on("windows", "win-done", COMPLETED_PILL, 2),
      on("studio", "studio-asks", pill("Awaiting Input"), 6),
      on("windows", "win-works", pill("Working"), 0),
      on("mac", "mac-works", pill("Working"), 0),
      on("mac", "mac-idle", null, 0),
    ]);
    const parted = partTurnsByGroup(rows, (item) => item.entry.thread.environmentId, [
      "mac",
      "windows",
    ]);
    // One without a place in the order goes last.
    expect(drawn(parted)).toEqual([
      "yours mac-done",
      "yours win-asks",
      "yours win-done",
      "yours studio-asks",
      "working mac-works",
      "working win-works",
      "idle mac-idle",
    ]);
  });
});

describe("the thread open in the chat", () => {
  const finished = entry("open", COMPLETED_PILL, { endedAt: at(4) });
  const read = entry("open", null, { endedAt: at(4) });
  const watched = nextOpenTurn(NO_OPEN_TURN, "open", entry("open", pill("Working")));
  const check = {
    messageId: MessageId.make("message-check"),
    turnId: TurnId.make("turn-open"),
    previousTurnId: null,
    previousStartedAt: null,
    previousUserMessageAt: null,
    previousCompletedAt: null,
    previousActivityAt: at(0),
    previousFailedAt: null,
    quiet: false,
  };

  it("stays in Your turn once read, until another thread is opened", () => {
    const opened = nextOpenTurn(NO_OPEN_TURN, "open", finished);
    const reading = nextOpenTurn(opened, "open", read);
    expect(arrange([row(read)], { open: reading })[0]).toMatchObject({
      turn: "yours",
      reason: { status: COMPLETED_PILL, since: at(4) },
    });
    // Read, one whose agent will come back says so, and is still being read.
    const comesBack = entry("open", pill("Checking back"), { endedAt: at(4) });
    expect(
      drawn(arrange([row(comesBack)], { open: nextOpenTurn(reading, "open", comesBack) })),
    ).toEqual(["yours open"]);
    const left = nextOpenTurn(reading, "other", entry("other", null));
    expect(drawn(arrange([row(read)], { open: left }))).toEqual(["idle open"]);
    expect(drawn(arrange([row(comesBack)], { open: left }))).toEqual(["working open"]);
  });

  it("does not move a watched thread to Your turn for a quiet check", () => {
    const quiet = entry("open", null, {
      thread: { scheduledAttention: { ...check, quiet: true } },
    });

    expect(nextOpenTurn(watched, "open", quiet).held).toBeNull();
  });

  const checkBacks = [
    {
      id: "wake",
      participantId: null,
      scheduledFor: at(10),
      exact: true,
      recurring: false,
      durable: false,
    },
  ];
  it.each([
    { kind: "visible result", prior: watched, result: {}, turn: "yours" },
    { kind: "newly opened check", prior: NO_OPEN_TURN, result: {}, turn: "yours" },
    { kind: "result with a check-back", prior: watched, result: { checkBacks }, turn: "yours" },
    {
      kind: "quiet check",
      prior: watched,
      result: { scheduledAttention: { ...check, quiet: true } },
      turn: "idle",
    },
  ])("puts a $kind in $turn after a visit during capture", ({ prior, result, turn }) => {
    // The session is ready at minute 4, but capture delivers that completion after the visit.
    const session = {
      status: "ready",
      orchestrationStatus: "ready",
      provider: null,
      createdAt: at(0),
      updatedAt: at(4),
    } as const;
    const lastVisitedAt = at(5);
    const visited = (thread: SidebarThreadSummary): TurnEntry => ({
      ...read,
      thread,
      lastVisitedAt,
      status: resolveThreadStatusPill({ thread, lastVisitedAt }),
    });
    const capturing = visited({
      ...read.thread,
      session,
      scheduledAttention: check,
      latestTurn: { ...read.thread.latestTurn!, state: "running", completedAt: null },
    });
    const pending = nextOpenTurn(prior, "open", capturing);
    const ended = visited({ ...read.thread, session, ...result });

    const open = nextOpenTurn(pending, "open", ended);

    expect(arrange([row(ended)], { open })[0]?.turn).toBe(turn);
  });

  const scheduledAttention = {
    ...check,
    turnId: TurnId.make("turn-check"),
    previousTurnId: read.thread.latestTurn!.turnId,
    previousStartedAt: at(0),
    previousCompletedAt: at(4),
    previousActivityAt: at(4),
  };
  const retained = { ...scheduledAttention, quiet: true };
  it.each([
    { kind: "quiet", checkBacks: [], retained, visit: at(5), since: at(4) },
    { kind: "quiet with a check-back", checkBacks, retained, visit: at(9), since: at(4) },
    {
      kind: "visible with a check-back",
      checkBacks,
      retained: undefined,
      visit: at(9),
      since: at(8),
    },
  ])("holds the result from $since when the check is $kind", (result) => {
    const opened = nextOpenTurn(NO_OPEN_TURN, "open", finished);
    const reading = nextOpenTurn(opened, "open", read);
    const running = {
      turnId: scheduledAttention.turnId,
      state: "running" as const,
      requestedAt: at(6),
      startedAt: at(6),
      completedAt: null,
      assistantMessageId: null,
    };
    const checking = entry("open", pill("Working"), {
      thread: { scheduledAttention, latestTurn: running },
      entry: { lastVisitedAt: at(5) },
    });
    const ended = entry("open", null, {
      endedAt: at(8),
      thread: {
        checkBacks: result.checkBacks,
        scheduledAttention: result.retained,
        latestTurn: { ...running, state: "completed", completedAt: at(8) },
      },
      entry: { lastVisitedAt: result.visit },
    });
    const watching = nextOpenTurn(reading, "open", checking);
    const settled = { ...ended, status: resolveThreadStatusPill(ended) };

    const open = nextOpenTurn(watching, "open", settled);

    expect(arrange([row(settled)], { open })[0]).toMatchObject({
      turn: "yours",
      reason: { status: COMPLETED_PILL, since: result.since },
    });
  });

  it("becomes the user's turn when it finishes while they watch, not when they stop it", () => {
    expect(drawn(arrange([row(read)], { open: nextOpenTurn(watched, "open", read) }))).toEqual([
      "yours open",
    ]);
    const stopped = entry("open", null, {
      thread: { latestTurn: { ...read.thread.latestTurn!, state: "interrupted" } },
    });
    expect(
      drawn(arrange([row(stopped)], { open: nextOpenTurn(watched, "open", stopped) })),
    ).toEqual(["idle open"]);
  });

  it("stays idle when it was idle before it was opened", () => {
    const open = nextOpenTurn(NO_OPEN_TURN, "open", read);
    expect(drawn(arrange([row(read)], { open }))).toEqual(["idle open"]);
  });

  it("stays listed when reading it would file it under Wrapped, unless the user wrapped it", () => {
    const open = nextOpenTurn(NO_OPEN_TURN, "open", finished);
    const filed = { ...read, isDone: true, doneAt: at(5) };
    expect(keepOpenTurnListed([filed], open)[0]).toMatchObject({ isDone: false, doneAt: null });
    const wrapped = [{ ...filed, wrappedByUser: true }];
    expect(keepOpenTurnListed(wrapped, open)).toBe(wrapped);
  });
});

describe("threads on a computer that went offline", () => {
  const on = (computer: string, key: string, status: ThreadStatusPill | null = null) =>
    entry(key, status, { thread: { environmentId: EnvironmentId.make(computer) } });

  it("leave Idle, unless a row holds a thread that is still in reach or has to stay", () => {
    const rows = arrange([
      row(on("windows", "win-asks", pill("Awaiting Input"))),
      row(on("mac", "mac-idle"), [on("windows", "win-child")]),
      row(on("windows", "win-idle")),
      row(on("windows", "win-family"), [on("windows", "win-child-2")]),
      row(on("windows", "win-parent"), [on("mac", "mac-child")]),
      row(on("windows", "win-open")),
    ]);
    const kept = dropLostIdleRows(rows, {
      lostComputers: new Set(["windows"]),
      staysShown: (item) => item.entry.threadKey === "win-open",
    });
    expect(drawn(kept)).toEqual([
      "yours win-asks",
      "idle mac-idle",
      "idle win-parent",
      "idle win-open",
    ]);
  });

  it("stay when the user picked one computer, or when none is in reach", () => {
    const computer = (environmentId: string, isPrimary = false) => ({ environmentId, isPrimary });
    const lost = new Set(["windows", "studio"]);
    const all = [computer("mac", true), computer("windows"), computer("studio")];
    expect([...lostComputersToHide(all, lost, null)]).toEqual(["windows", "studio"]);
    expect(lostComputersToHide(all, lost, "windows").size).toBe(0);
    // A phone, which is no computer in the list itself.
    expect(lostComputersToHide(all.slice(1), lost, null).size).toBe(0);
  });
});

describe("foldIdleRows", () => {
  const idle = (key: string, minute: number, extra: Partial<SidebarThreadSummary> = {}) =>
    row(entry(key, null, { endedAt: at(minute), thread: extra }));
  // By title, so the latest ones aren't the first ones.
  const rows = [
    row(entry("asks", pill("Awaiting Input"))),
    row(entry("works", pill("Working"))),
    idle("lead", 1),
    idle("pinned", 1, { pinnedAt: at(0) }),
    idle("a", 2),
    idle("b", 9),
    idle("c", 3),
    idle("d", 8),
    idle("e", 7),
  ].map((item) =>
    item.entry.threadKey === "lead" ? { ...item, entry: { ...item.entry, isLead: true } } : item,
  );
  const fold = (
    input: Partial<Parameters<typeof arrangeByTurn>[1]> = {},
    options: Partial<Parameters<typeof foldIdleRows>[1]> = {},
    from = rows,
  ) => {
    const { visible, foldedCount } = foldIdleRows(arrange(from, input), {
      expanded: false,
      staysShown: () => false,
      ...options,
    });
    return { shown: visible.map((item) => item.entry.threadKey).join(" "), foldedCount };
  };

  it("shows the lead chat, the pins and the three latest idle threads, in the user's sort", () => {
    expect(fold()).toEqual({ shown: "asks works lead pinned b d e", foldedCount: 2 });
    expect(fold({}, { expanded: true })).toEqual({
      shown: "asks works lead pinned a b c d e",
      foldedCount: 2,
    });
    // One row takes no more room than the line that would stand in for it.
    expect(fold({}, {}, rows.slice(0, -1))).toEqual({
      shown: "asks works lead pinned a b c d",
      foldedCount: 0,
    });
  });

  it("counts having a thread open as the latest thing in it, so one just read stays in sight", () => {
    const visits = { openKey: "c", lastOpenMs: new Map([["a", Date.parse(at(20))]]) };
    expect(fold({ visits }).shown).toBe("asks works lead pinned a b c");
    // A thread read on another computer counts for the family it sits in here.
    const family = {
      ...idle("family", 0),
      remoteChildren: [
        { threadKey: "elsewhere", isDone: false, status: null, settledAt: at(0) },
      ] as unknown as InboxLiveRow<TurnEntry>["remoteChildren"],
    };
    const lastOpenMs = new Map([["elsewhere", Date.parse(at(20))]]);
    expect(fold({ visits: { openKey: null, lastOpenMs } }, {}, [...rows, family]).shown).toBe(
      "asks works lead pinned b d family",
    );
  });

  it("never folds a row that has to stay, or a failure on another computer", () => {
    expect(fold({}, { staysShown: (item) => item.entry.threadKey === "a" }).shown).toBe(
      "asks works lead pinned a b c d e",
    );
    const failed = {
      ...idle("far", 0),
      remoteChildren: [
        { threadKey: "elsewhere", isDone: false, status: pill("Failed"), settledAt: at(0) },
      ] as unknown as InboxLiveRow<TurnEntry>["remoteChildren"],
    };
    expect(fold({}, {}, [...rows, failed])).toEqual({
      shown: "asks works lead pinned b d e far",
      foldedCount: 2,
    });
  });

  it("goes on showing the same rows while the pointer holds the list", () => {
    const places = turnPlacesOf(arrange(rows));
    // One is written to, and one pinned, from somewhere else.
    const later = rows.map((item) =>
      item.entry.threadKey === "a"
        ? idle("a", 30, { latestUserMessageAt: at(30) })
        : item.entry.threadKey === "c"
          ? idle("c", 3, { pinnedAt: at(30) })
          : item,
    );
    expect(fold({ places }, {}, later).shown).toBe("asks works lead pinned b d e");
    expect(fold({}, {}, later).shown).toBe("asks works lead pinned a b c d e");
  });
});

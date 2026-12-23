/** Made-up storage data for the tests of these screens. */
import type {
  StorageDrive,
  StorageItem,
  StorageJob,
  StorageJobItem,
  StoragePictureMove,
  StorageReport,
  StorageSnapshot,
} from "@threadlines/contracts";

const GB = 1e9;

export const TEST_DRIVE: StorageDrive = {
  id: "C:\\",
  name: "C:",
  totalBytes: 1000 * GB,
  freeBytes: 212 * GB,
  main: true,
};

export const TEST_SECOND_DRIVE: StorageDrive = {
  id: "D:\\",
  name: "D:",
  totalBytes: 2000 * GB,
  freeBytes: 1640 * GB,
  main: false,
};

export function testItem(overrides: Partial<StorageItem> & { readonly id: string }): StorageItem {
  return {
    group: "safe",
    title: overrides.id,
    detail: "Made again when a tool needs it.",
    bytes: 10 * GB,
    parts: [],
    ...overrides,
  };
}

export const TEST_SAFE_ITEMS: ReadonlyArray<StorageItem> = [
  testItem({
    id: "build",
    title: "Build files in 12 idle worktrees",
    detail: "From worktrees nobody used for 7 days. Your next build there makes them again.",
    bytes: 48.6 * GB,
  }),
  testItem({
    id: "npm",
    title: "npm cache",
    detail: "npm downloads packages again when a project needs them.",
    bytes: 9.4 * GB,
  }),
  testItem({
    id: "downloads",
    title: "Other download caches",
    detail: "Each tool downloads these again.",
    bytes: 3.2 * GB,
    parts: [
      { id: "electron", title: "Electron", bytes: 1.9 * GB },
      { id: "pip", title: "pip", bytes: 1.3 * GB },
    ],
  }),
  testItem({
    id: "gradle",
    title: "Gradle cache",
    detail: "Gradle downloads its packages again.",
    bytes: 5.1 * GB,
    blocked: "Gradle is running.",
  }),
];

export const TEST_CHECK_ITEMS: ReadonlyArray<StorageItem> = [
  testItem({
    id: "docker",
    group: "check",
    title: "Docker",
    detail: "Docker isn't running. Start it to see which images and build cache it can clear.",
    bytes: null,
    action: { label: "Start", destructive: false },
  }),
  testItem({
    id: "bin",
    group: "check",
    title: "Recycle Bin",
    detail: "Files you already deleted. Emptying it is permanent.",
    bytes: 12.3 * GB,
    action: {
      label: "Empty",
      destructive: true,
      confirm: { title: "Empty the Recycle Bin?", text: "You can't get these files back." },
    },
  }),
  testItem({
    id: "emulators",
    group: "check",
    title: "3 Android emulators",
    detail: "Deleting one erases the apps and data inside it.",
    bytes: 14.5 * GB,
    parts: [
      { id: "phone", title: "Test phone", bytes: 7.5 * GB, selectable: true },
      { id: "tablet", title: "Test tablet", bytes: 5 * GB, selectable: true },
      { id: "old", title: "Old phone", bytes: 2 * GB, selectable: true },
    ],
    action: {
      label: "Delete",
      destructive: true,
      confirm: {
        title: "Delete these emulators?",
        text: "The apps and data inside them are lost.",
      },
    },
  }),
  testItem({
    id: "legacy",
    group: "check",
    title: "Old data folder",
    detail: "It may hold the only copy of older work, so it isn't offered here.",
    bytes: 2.7 * GB,
  }),
];

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

/** 12 worktrees, biggest first. The second was used today. */
export const TEST_RECENT_ITEM: StorageItem = testItem({
  id: "recent",
  group: "check",
  title: "Packages and build files in 12 recent worktrees",
  detail:
    "From worktrees used in the last 7 days, with nothing running. The next setup or build makes them again.",
  bytes: 78 * GB,
  parts: Array.from({ length: 12 }, (_, index) => ({
    id: `tree-${index + 1}`,
    title: `Shop, feat/part-${index + 1}`,
    bytes: (12 - index) * GB,
    selectable: true,
    usedAt: hoursAgo(index === 1 ? 5 : 24 * (1 + (index % 6)) + 1),
    ...(index === 1 ? { startsOff: true } : {}),
  })),
  action: {
    label: "Clear",
    destructive: false,
    confirm: {
      title: "Clear packages and build files?",
      text: "Code, branches and chats stay.",
    },
  },
});

export function testReport(overrides: Partial<StorageReport> = {}): StorageReport {
  return {
    scanId: "scan-1",
    // An hour ago, but still today: an older scan shows its date too.
    scannedAt: new Date(
      Math.max(new Date().setHours(0, 0, 0, 0), Date.now() - 60 * 60_000),
    ).toISOString(),
    drive: TEST_DRIVE,
    categories: [
      {
        id: "worktrees",
        title: "Worktrees",
        bytes: 164.2 * GB,
        lines: [
          {
            id: "used",
            title: "31 still in use",
            bytes: 96.4 * GB,
            entries: [
              {
                id: "checkout",
                title: "Shop, feat/checkout",
                bytes: 14.2 * GB,
                usedAt: hoursAgo(50),
                note: "In use by a running program.",
              },
              { id: "search", title: "Shop, feat/search", bytes: 9.1 * GB, usedAt: hoursAgo(3) },
            ],
            moreEntries: 29,
          },
          { id: "idle", title: "12 idle", bytes: 67.8 * GB },
          { id: "locked", title: "On a locked folder", bytes: null },
        ],
        note: "These sizes count only what deleting a worktree frees.",
      },
      {
        id: "virtual",
        title: "Docker and virtual machines",
        bytes: 88 * GB,
        lines: [
          { id: "docker", title: "Docker", bytes: 73.5 * GB },
          { id: "android", title: "Android emulators", bytes: 14.5 * GB },
        ],
      },
      {
        id: "caches",
        title: "Package caches",
        bytes: 41.5 * GB,
        lines: [
          { id: "npm", title: "npm", bytes: 9.4 * GB },
          { id: "other", title: "Other download caches", bytes: 32.1 * GB },
        ],
      },
      {
        id: "trash",
        title: "Recycle Bin",
        bytes: 12.3 * GB,
        lines: [{ id: "bin", title: "Deleted files", bytes: 12.3 * GB }],
      },
      {
        id: "agents",
        title: "Agents and Threadlines",
        bytes: 19.8 * GB,
        lines: [{ id: "agents", title: "Agent chat history", bytes: 19.8 * GB }],
        note: "Threads need their agent history to continue, so it is never offered for deletion here.",
      },
      {
        id: "other",
        title: "Apps and your files",
        bytes: 462.2 * GB,
        lines: [
          { id: "rest", title: "Apps and other files", bytes: 462.2 * GB },
          {
            id: "personal",
            title: "Photos and documents",
            bytes: null,
            note: "Not measured",
          },
        ],
      },
    ],
    items: [...TEST_SAFE_ITEMS, ...TEST_CHECK_ITEMS],
    ...overrides,
  };
}

export const TEST_PICTURE_MOVE: StoragePictureMove = {
  phase: "ready",
  title: "Threadlines database",
  detail:
    "The database holds pictures from old chats. Moving them to files shrinks it. No picture is lost.",
  bytes: 2.2 * GB,
  action: {
    label: "Shrink",
    confirm: {
      title: "Shrink the Threadlines database?",
      text: "Threadlines moves pictures from old chats to files while you keep working. Then restart Threadlines to get the space back. Restarting takes about 3 minutes longer. The drive gets fuller before that, so this needs 23.5 GB of free space.",
    },
  },
};

export function testSnapshot(overrides: Partial<StorageSnapshot> = {}): StorageSnapshot {
  return {
    space: { drives: [TEST_DRIVE], readAt: new Date().toISOString() },
    report: testReport(),
    scan: null,
    scanError: null,
    job: null,
    driveOffer: null,
    ...overrides,
  };
}

export function testJob(
  items: ReadonlyArray<Partial<StorageJobItem> & { readonly itemId: string }>,
  overrides: Partial<StorageJob> = {},
): StorageJob {
  return {
    requestId: "request-1",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    items: items.map((item) => ({
      title: item.itemId,
      status: "waiting" as const,
      freedBytes: null,
      ...item,
    })),
    ...overrides,
  };
}

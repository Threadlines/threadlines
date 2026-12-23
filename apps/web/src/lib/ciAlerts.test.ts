import type { CiAlertsSnapshot, ProjectId } from "@threadlines/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const fixtures = vi.hoisted(() => ({
  report: null as ((snapshot: unknown) => void) | null,
  attended: true,
  updateAlerts: vi.fn(async () => undefined),
  notify: vi.fn(),
  sound: vi.fn(),
  addToast: vi.fn((_toast: unknown) => "notice"),
  closeToast: vi.fn(),
}));

vi.mock("../environments/computerCapabilities", () => ({
  knownComputerIds: () => ["desk"],
  readConnectedComputerCapability: () => true,
}));
vi.mock("../environments/primary", () => ({
  subscribePrimaryEnvironmentDescriptor: () => () => undefined,
}));
vi.mock("../environments/runtime", () => {
  const connection = {
    client: {
      ci: {
        subscribeAlerts: (listener: (snapshot: unknown) => void) => {
          fixtures.report = listener;
          return () => undefined;
        },
        updateAlerts: fixtures.updateAlerts,
      },
    },
  };
  const store = { subscribe: () => () => undefined };
  return {
    readEnvironmentConnection: () => connection,
    subscribeEnvironmentConnections: () => () => undefined,
    useSavedEnvironmentRegistryStore: store,
    useSavedEnvironmentRuntimeStore: store,
  };
});
vi.mock("../hooks/useSettings", () => ({ getClientSettings: () => ({ alertSound: true }) }));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (options: unknown) => options,
  toastManager: { add: fixtures.addToast, close: fixtures.closeToast },
}));
vi.mock("./alertSoundPlayer", () => ({ playAlertSound: fixtures.sound }));
vi.mock("./systemNotification", () => ({ showSystemNotification: fixtures.notify }));
vi.mock("./pageAttention", () => ({
  isPageAttended: () => fixtures.attended,
  onPageAttentionChange: () => () => undefined,
}));

import { startCiAlerts } from "./ciAlerts";
import { useCiAlertsStore } from "./ciAlertsStore";

function snapshot(...ids: string[]): CiAlertsSnapshot {
  return {
    repositories: [],
    failures: ids.map((id) => ({
      id,
      projectId: "project" as ProjectId,
      host: "github.com",
      repository: "Threadlines/threadlines",
      runId: id,
      workflowName: "Desktop Release",
      title: "Desktop Release nightly",
      kind: "main",
      branch: "main",
      job: "Build Windows",
      url: `https://github.com/Threadlines/threadlines/actions/runs/${id}`,
      failedAt: new Date().toISOString(),
      announce: true,
      seen: false,
    })),
  };
}

const open = vi.fn();
let pathname = "/";
let stop: () => void;

beforeEach(() => {
  stop = startCiAlerts({ pathname: () => pathname, open });
});
afterEach(() => stop());

it("shows a failure with a way to its run, and a system notification only while nobody looks", () => {
  fixtures.report!(snapshot());
  fixtures.report!(snapshot("1"));
  expect(fixtures.addToast).toHaveBeenCalledTimes(1);
  const toast = fixtures.addToast.mock.calls[0]![0] as {
    title: string;
    description: string;
    actionProps: { onClick: () => void };
  };
  expect(toast.title).toBe("Desktop Release nightly failed");
  expect(toast.description).toBe("Build Windows in Threadlines/threadlines");
  expect(fixtures.sound).toHaveBeenCalledWith("done");
  expect(fixtures.notify).not.toHaveBeenCalled();

  toast.actionProps.onClick();
  expect(open).toHaveBeenCalledWith("/ci/github.com/Threadlines/threadlines/1");
  expect(fixtures.closeToast).toHaveBeenCalledWith("notice");
  expect(fixtures.updateAlerts).toHaveBeenCalledWith({ seen: ["1"] });
  expect(useCiAlertsStore.getState().failures[0]?.seen).toBe(true);

  fixtures.attended = false;
  fixtures.report!(snapshot("2", "1"));
  expect(fixtures.notify).toHaveBeenCalledTimes(1);

  // The run is open, in another spelling, on a window someone is looking at.
  fixtures.attended = true;
  pathname = "/ci/github.com/threadlines/threadlines/3";
  fixtures.report!(snapshot("3", "2", "1"));
  expect(fixtures.addToast).toHaveBeenCalledTimes(2);
  expect(fixtures.updateAlerts).toHaveBeenLastCalledWith({ seen: ["3"] });
});

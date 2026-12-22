import type { EnvironmentId } from "@threadlines/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { create } from "zustand";

const PC = "env-pc" as EnvironmentId;

const mocks = vi.hoisted(() => ({
  disconnect: vi.fn<(environmentId: string) => Promise<void>>(),
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  reconnect: vi.fn(),
  openCodeDialog: vi.fn(),
  running: [] as { environmentId: string }[],
  toasts: { add: vi.fn(), update: vi.fn(), close: vi.fn() },
}));

vi.mock("../environments/runtime", () => ({
  disconnectSavedEnvironmentByUser: mocks.disconnect,
  useSavedEnvironmentRegistryStore: create(() => ({ byId: {} })),
  useSavedEnvironmentRuntimeStore: create(() => ({ byId: {} })),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("../store", () => ({
  selectRunningSidebarThreadsAcrossEnvironments: () => mocks.running,
  useStore: { getState: () => ({}) },
}));
vi.mock("./computerConnectionNotices", () => ({ reconnectComputer: mocks.reconnect }));
vi.mock("./settings/connections/JoinComputerDialog", () => ({
  openConnectComputerDialog: mocks.openCodeDialog,
}));
vi.mock("./ui/toast", () => ({
  failureNotice: (input: object) => ({ type: "error", ...input }),
  stackedThreadToast: (input: object) => input,
  toastManager: mocks.toasts,
}));

import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { connectComputer, disconnectComputer } from "./disconnectComputer";

function save(input: {
  readonly ssh?: boolean;
  readonly disconnectedByUser?: boolean;
  readonly connectionState?: string;
  readonly authState?: string;
}) {
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [PC]: {
        environmentId: PC,
        label: "Basement PC",
        ...(input.ssh ? { desktopSsh: { alias: "pc" } } : {}),
        ...(input.disconnectedByUser ? { disconnectedByUser: true } : {}),
      },
    },
  } as never);
  useSavedEnvironmentRuntimeStore.setState({
    byId: {
      [PC]: {
        connectionState: input.connectionState ?? "connected",
        authState: input.authState ?? "authenticated",
      },
    },
  } as never);
}

const notice = () => mocks.toasts.add.mock.calls[0]?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.running = [];
  mocks.toasts.add.mockReturnValue("notice-1");
  mocks.confirm.mockResolvedValue(true);
  mocks.disconnect.mockImplementation(async () => {
    save({ disconnectedByUser: true, connectionState: "disconnected" });
  });
});

describe("disconnectComputer", () => {
  it("says what keeps working there, and Reconnect carries on in the same notice", async () => {
    save({});
    mocks.running = [{ environmentId: PC }, { environmentId: PC }, { environmentId: "env-other" }];
    await disconnectComputer(PC);

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(notice()).toMatchObject({
      title: "Disconnected from Basement PC",
      description: "2 threads keep working there.",
    });

    notice().actionProps.onClick();
    expect(mocks.reconnect).toHaveBeenCalledWith(PC, "Basement PC", { noticeId: "notice-1" });
    // The flag lifting now is this Reconnect, so its progress stays up.
    save({});
    expect(mocks.toasts.close).not.toHaveBeenCalled();
  });

  it("takes the notice down once it is connected some other way", async () => {
    save({});
    await disconnectComputer(PC);
    expect(mocks.toasts.close).not.toHaveBeenCalled();
    save({});
    expect(mocks.toasts.close).toHaveBeenCalledWith("notice-1");
  });

  it("leaves out the count for a computer out of reach", async () => {
    save({ connectionState: "error" });
    mocks.running = [{ environmentId: PC }];
    await disconnectComputer(PC);
    expect(notice()).not.toHaveProperty("description");
  });

  it("asks before it stops working threads over SSH, and does nothing on Cancel", async () => {
    save({ ssh: true });
    mocks.running = [{ environmentId: PC }];
    mocks.confirm.mockResolvedValue(false);
    await disconnectComputer(PC);
    expect(mocks.confirm).toHaveBeenCalledWith(
      "Disconnect from Basement PC?\nOver SSH, this also stops Threadlines and the thread working there.",
    );
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.toasts.add).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValue(true);
    await disconnectComputer(PC);
    expect(mocks.disconnect).toHaveBeenCalledWith(PC);
    // Nothing keeps working there, so it doesn't say so.
    expect(notice()).not.toHaveProperty("description");
  });

  it("asks over SSH while the connection is down too, since the threads may still be working", async () => {
    save({ ssh: true, connectionState: "connecting" });
    mocks.running = [{ environmentId: PC }];
    mocks.confirm.mockResolvedValue(false);
    await disconnectComputer(PC);
    expect(mocks.confirm).toHaveBeenCalledWith(
      "Disconnect from Basement PC?\nOver SSH, this also stops Threadlines and any threads still working there.",
    );
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it("disconnects an idle SSH computer without asking", async () => {
    save({ ssh: true });
    await disconnectComputer(PC);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalledWith(PC);
  });

  it("says when Threadlines couldn't be stopped there, unless it was out of reach", async () => {
    mocks.disconnect.mockRejectedValue(new Error("ssh failed"));
    save({ ssh: true });
    await disconnectComputer(PC);
    expect(mocks.toasts.add.mock.calls.map(([toast]) => toast.title)).toEqual([
      "Disconnected from Basement PC",
      "Couldn't stop Threadlines on Basement PC",
    ]);

    mocks.toasts.add.mockClear();
    save({ ssh: true, connectionState: "error" });
    await disconnectComputer(PC);
    expect(mocks.toasts.add).toHaveBeenCalledOnce();
  });
});

describe("connectComputer", () => {
  it("shows its progress in a notice", () => {
    save({ disconnectedByUser: true, connectionState: "disconnected" });
    connectComputer(PC);
    expect(notice()).toEqual({ type: "loading", title: "Reconnecting to Basement PC..." });
    expect(mocks.reconnect).toHaveBeenCalledWith(PC, "Basement PC", { noticeId: "notice-1" });
  });

  it("asks for a new code when its sign-in ended", () => {
    save({ connectionState: "error", authState: "requires-auth" });
    connectComputer(PC, { noticeId: "notice-9" });
    expect(mocks.openCodeDialog).toHaveBeenCalledOnce();
    expect(mocks.toasts.close).toHaveBeenCalledWith("notice-9");
    expect(mocks.reconnect).not.toHaveBeenCalled();
  });
});

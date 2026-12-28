import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentStatusLine, deriveAgentStatus } from "./agentStatus";

const CODEX = ProviderDriverKind.make("codex");
const CURSOR = ProviderDriverKind.make("cursor");

function snapshot(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    driver: CODEX,
    instanceId: ProviderInstanceId.make("codex"),
    enabled: true,
    installed: true,
    version: "0.160.0",
    status: "ready",
    auth: { status: "authenticated", label: "ChatGPT Pro" },
    checkedAt: "2026-10-04T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [],
    ...overrides,
  };
}

const INSTALL_ADVISORY = {
  status: "unknown",
  currentVersion: null,
  latestVersion: null,
  updateCommand: null,
  canUpdate: false,
  installCommand: "npm install -g @openai/codex",
  canInstall: true,
  checkedAt: null,
  message: null,
} as const satisfies ServerProvider["versionAdvisory"];

describe("deriveAgentStatus", () => {
  it("names one state per situation", () => {
    const status = (snap: ServerProvider | undefined, enabled = true, driverKind = CODEX) =>
      deriveAgentStatus({ enabled, driverKind, snapshot: snap }).kind;

    expect(status(snapshot())).toBe("ready");
    expect(status(snapshot({ auth: { status: "unauthenticated" } }))).toBe("needsSignIn");
    expect(
      status(snapshot({ installed: false, auth: { status: "unknown" }, status: "error" })),
    ).toBe("notInstalled");
    expect(
      status(
        snapshot({
          installed: false,
          auth: { status: "unknown" },
          versionAdvisory: INSTALL_ADVISORY,
          updateState: {
            status: "running",
            startedAt: null,
            finishedAt: null,
            message: null,
            output: null,
          },
        }),
      ),
    ).toBe("installing");
    expect(status(snapshot({ status: "error", message: "OpenCode 1.0 is too old." }))).toBe(
      "problem",
    );
  });

  it("says why an install failed in the server's words, never the command's output", () => {
    const reason =
      "Couldn't reach the download site. Check your internet connection, then try again.";
    const failed = snapshot({
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      versionAdvisory: INSTALL_ADVISORY,
      updateState: {
        status: "failed",
        startedAt: null,
        finishedAt: null,
        message: reason,
        output: "irm : nope\n+ FullyQualifiedErrorId : WebCmdletWebResponseException",
      },
    });
    const status = deriveAgentStatus({ enabled: true, driverKind: CODEX, snapshot: failed });
    expect(agentStatusLine({ status, needs: "Uses your ChatGPT plan.", snapshot: failed })).toBe(
      `Install failed. ${reason}`,
    );
  });

  it("offers a reinstall, not a sign-in, for a CLI that cannot start", () => {
    const broken = snapshot({
      version: null,
      status: "error",
      runnable: false,
      // A half-finished update can leave the sign-in unreadable too.
      auth: { status: "unauthenticated" },
      message: "Codex is installed but cannot start. Missing optional dependency.",
      versionAdvisory: {
        ...INSTALL_ADVISORY,
        installCommand: null,
        canInstall: false,
        updateCommand: "npm install -g @openai/codex@latest",
        canUpdate: true,
        canRepair: true,
      },
    });

    expect(deriveAgentStatus({ enabled: true, driverKind: CODEX, snapshot: broken })).toEqual({
      kind: "problem",
      headline: "Can't start",
      detail: "Reinstalling should fix it.",
      repair: {
        kind: "reinstall",
        command: "npm install -g @openai/codex@latest",
        status: "idle",
        message: null,
      },
    });
    // The reinstall is its own command where the update runs the CLI itself;
    // a server from before that field reinstalled with its update command.
    const cursor = deriveAgentStatus({
      enabled: true,
      driverKind: CURSOR,
      snapshot: {
        ...broken,
        versionAdvisory: {
          ...broken.versionAdvisory!,
          updateCommand: "cursor-agent update",
          repairCommand: "curl https://cursor.com/install -fsS | bash",
        },
      },
    });
    expect(cursor).toMatchObject({
      repair: { kind: "reinstall", command: "curl https://cursor.com/install -fsS | bash" },
    });
    // An update that failed before the CLI broke is not a failed reinstall,
    // and an older "still outdated" verdict says nothing about this.
    const afterFailedUpdate = deriveAgentStatus({
      enabled: true,
      driverKind: CODEX,
      snapshot: {
        ...broken,
        updateState: {
          status: "unchanged",
          startedAt: null,
          finishedAt: null,
          message: "Update command completed, but Threadlines still detects an outdated version.",
          output: null,
        },
      },
    });
    expect(afterFailedUpdate).toMatchObject({ kind: "problem", repair: { status: "idle" } });
    // No command Threadlines can run: the CLI's own reason is the diagnosis.
    const { versionAdvisory: _advisory, ...manual } = broken;
    expect(deriveAgentStatus({ enabled: true, driverKind: CODEX, snapshot: manual })).toEqual({
      kind: "problem",
      headline: "Can't start",
      detail: "Codex is installed but cannot start.",
    });
  });

  it("never calls a provisional snapshot ready or missing", () => {
    // Codex's pending snapshot says installed: false, ACP's says true with
    // unknown auth; neither has been checked yet.
    const pendingCodex = snapshot({
      installed: false,
      status: "warning",
      statusReason: "provider_probe_pending",
      auth: { status: "unknown" },
    });
    const pendingCursor = snapshot({
      driver: CURSOR,
      instanceId: ProviderInstanceId.make("cursor"),
      installed: true,
      status: "warning",
      statusReason: "provider_probe_pending",
      auth: { status: "unknown" },
    });

    expect(deriveAgentStatus({ enabled: true, driverKind: CODEX, snapshot: pendingCodex })).toEqual(
      { kind: "checking" },
    );
    expect(
      deriveAgentStatus({ enabled: true, driverKind: CURSOR, snapshot: pendingCursor }),
    ).toEqual({ kind: "checking" });
    // Just turned on: the snapshot still says off until the server catches up.
    expect(
      deriveAgentStatus({
        enabled: true,
        driverKind: CODEX,
        snapshot: snapshot({ enabled: false }),
      }),
    ).toEqual({ kind: "checking" });
  });

  it("reports what the file-only look found for a turned-off agent", () => {
    const off = snapshot({
      enabled: false,
      installed: false,
      status: "disabled",
      auth: { status: "unknown" },
      detection: { status: "found", path: "/usr/local/bin/codex" },
    });

    expect(deriveAgentStatus({ enabled: false, driverKind: CODEX, snapshot: off })).toEqual({
      kind: "off",
      detection: { status: "found", path: "/usr/local/bin/codex" },
    });
    // Just turned off: a snapshot still describing the running agent carries no detection yet.
    expect(deriveAgentStatus({ enabled: false, driverKind: CODEX, snapshot: snapshot() })).toEqual({
      kind: "off",
      detection: null,
    });
  });

  it("reports an enabled provider with an unavailable snapshot as a problem", () => {
    const unavailable = snapshot({
      enabled: false,
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      availability: "unavailable",
      unavailableReason: "Cannot prepare Codex shadow home.",
      message: "Cannot prepare Codex shadow home.",
    });

    expect(deriveAgentStatus({ enabled: true, driverKind: CODEX, snapshot: unavailable })).toEqual({
      kind: "problem",
      headline: "Unavailable",
      detail: "Cannot prepare Codex shadow home.",
    });
    expect(
      deriveAgentStatus({
        enabled: true,
        driverKind: CODEX,
        snapshot: {
          ...unavailable,
          unavailableReason: undefined,
          message: "Fallback error message.",
        },
      }),
    ).toEqual({
      kind: "problem",
      headline: "Unavailable",
      detail: "Fallback error message.",
    });
    expect(deriveAgentStatus({ enabled: false, driverKind: CODEX, snapshot: unavailable })).toEqual(
      {
        kind: "off",
        detection: null,
      },
    );
  });
});

import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";

import { providerSignInStatusText } from "./providerSignIn";
import {
  PROVIDER_STATUS_SLOW_NOTICE_DELAY_MS,
  PROVIDER_STATUS_TIMEOUT_NOTICE_DELAY_MS,
  shouldShowProviderStatusNotice,
  withoutLoginCommand,
} from "./providerStatusNotice";

const CHECKED_AT_MS = Date.UTC(2026, 5, 1, 12, 0, 0);
const CHECKED_AT_ISO = new Date(CHECKED_AT_MS).toISOString();

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    auth: { status: "unknown" },
    checkedAt: CHECKED_AT_ISO,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    displayName: "Codex",
    installed: true,
    instanceId: ProviderInstanceId.make("codex"),
    models: [],
    slashCommands: [],
    skills: [],
    status: "warning",
    version: null,
    message: "Codex provider has limited availability.",
    ...overrides,
  };
}

describe("withoutLoginCommand", () => {
  it("drops the command the Sign in button runs, and keeps what only the user can do", () => {
    const vertex =
      "Sign in to Google Cloud on the computer that runs Threadlines: `gcloud auth application-default login`.";
    const muse = "Sign in with your Meta account to use your plan (`muse logout`, then Sign in).";
    for (const message of [
      "Codex CLI is not authenticated. Run `codex login` and try again.",
      "Claude is not signed in. Run `claude auth login` to sign in.",
      "fx isn't signed in. Use Sign in, or run `wsl fx login` in a terminal.",
    ]) {
      expect(withoutLoginCommand(message)).toBe("Complete the browser step and come back here.");
    }
    expect(withoutLoginCommand(vertex)).toBe(vertex);
    expect(withoutLoginCommand(muse)).toBe(muse);
  });
});

describe("providerSignInStatusText", () => {
  it("still points at the browser once a slow sign-in offers Settings too", () => {
    const signIn = {
      instanceId: ProviderInstanceId.make("codex"),
      elsewhere: null,
      canReachComputer: true,
      isActive: true,
      isStarting: false,
      hasRun: true,
      hasFailed: false,
      needsHandoff: true,
      asking: false,
      waitingInHandoff: false,
      lastLine: "",
      failureDetail: null,
      start: () => {},
      cancel: () => {},
    };
    expect(providerSignInStatusText(signIn)).toBe("Check your browser to sign in.");
    // A question is answered in Settings, so it says that instead.
    expect(providerSignInStatusText({ ...signIn, asking: true, waitingInHandoff: true })).toBe(
      "Signing in… continue in Settings.",
    );
  });
});

describe("shouldShowProviderStatusNotice", () => {
  it("hides pending Codex probe status before the slow notice delay", () => {
    expect(
      shouldShowProviderStatusNotice(
        makeProvider({
          statusReason: "provider_probe_pending",
        }),
        {
          nowMs: CHECKED_AT_MS + PROVIDER_STATUS_SLOW_NOTICE_DELAY_MS - 1,
        },
      ),
    ).toBe(false);
  });

  it("shows pending Codex probe status after the slow notice delay", () => {
    expect(
      shouldShowProviderStatusNotice(
        makeProvider({
          statusReason: "provider_probe_pending",
        }),
        {
          nowMs: CHECKED_AT_MS + PROVIDER_STATUS_SLOW_NOTICE_DELAY_MS,
        },
      ),
    ).toBe(true);
  });

  it("delays hydrated cached warnings and errors with old checkedAt until the slow probe window passes", () => {
    const observedAtMs = CHECKED_AT_MS + 24 * 60 * 60 * 1000;
    for (const status of ["warning", "error"] as const) {
      const hydrated = makeProvider({
        status,
        statusReason: "provider_probe_pending",
      });
      expect(
        shouldShowProviderStatusNotice(hydrated, {
          nowMs: observedAtMs + PROVIDER_STATUS_SLOW_NOTICE_DELAY_MS - 1,
          pendingObservedAtMs: observedAtMs,
        }),
      ).toBe(false);
      expect(
        shouldShowProviderStatusNotice(hydrated, {
          nowMs: observedAtMs + PROVIDER_STATUS_SLOW_NOTICE_DELAY_MS,
          pendingObservedAtMs: observedAtMs,
        }),
      ).toBe(true);
    }
  });

  it("hides provider probe timeouts before the timeout notice delay", () => {
    expect(
      shouldShowProviderStatusNotice(
        makeProvider({
          statusReason: "provider_probe_timeout",
        }),
        {
          nowMs: CHECKED_AT_MS + PROVIDER_STATUS_TIMEOUT_NOTICE_DELAY_MS - 1,
        },
      ),
    ).toBe(false);
  });

  it("shows provider probe timeouts after the timeout notice delay", () => {
    expect(
      shouldShowProviderStatusNotice(
        makeProvider({
          statusReason: "provider_probe_timeout",
        }),
        {
          nowMs: CHECKED_AT_MS + PROVIDER_STATUS_TIMEOUT_NOTICE_DELAY_MS,
        },
      ),
    ).toBe(true);
  });

  it("suppresses recoverable provider probe timeouts while a turn is active", () => {
    expect(
      shouldShowProviderStatusNotice(makeProvider({ statusReason: "provider_probe_timeout" }), {
        activeTurnInProgress: true,
        nowMs: CHECKED_AT_MS + PROVIDER_STATUS_TIMEOUT_NOTICE_DELAY_MS,
      }),
    ).toBe(false);
  });
});

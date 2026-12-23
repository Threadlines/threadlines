import { useAtomValue } from "@effect/atom-react";
import { sourceControlDiscoveryStateAtom } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  GitHubStarPlacement,
  GitHubStarPromptStatus,
  GitHubStarTelemetryEvent,
  RepositoryStarStatus,
  SourceControlDiscoveryResult,
  StarRepositoryResult,
} from "@threadlines/contracts";
import {
  canAskForGitHubStarOn,
  gitHubStarStatusAfterAsk,
  isGitHubStarProgressEligible,
} from "@threadlines/shared/githubStarState";
import { THREADLINES_GITHUB_URL, THREADLINES_SPONSOR_URL } from "@threadlines/shared/reportIssue";
import * as Option from "effect/Option";
import { useEffect, useSyncExternalStore } from "react";

import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import { readEnvironmentDescriptor } from "../environments/runtime";
import { usePrimarySessionAccess } from "../hooks/useAuthAccess";
import { isMobileLayoutNow } from "../hooks/useMediaQuery";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  updateClientSettingsAndPersist,
  useSettings,
} from "../hooks/useSettings";
import { ensureLocalApi } from "../localApi";
import { openExternalUrl } from "./externalLinks";
import { formatLocalCalendarDay } from "./githubStarPrompt.logic";
import {
  readSourceControlServer,
  subscribeSourceControlAuthChanges,
} from "./sourceControlDiscoveryState";

export { THREADLINES_GITHUB_URL, THREADLINES_SPONSOR_URL };

const PRIMARY_CACHE_KEY = "primary";
// Separate from CLIENT_SETTINGS_STORAGE_KEY so claiming never nests the
// non-reentrant Web Lock used by updateBrowserClientSettings.
const STAR_PROMPT_CLAIM_LOCK = "threadlines:github-star-prompt-claim";
const STAR_PROMPT_ELIGIBLE_LOCK = "threadlines:github-star-prompt-eligible";
const ELIGIBLE_REPORTED_STORAGE_KEY = "threadlines:github-star-prompt:eligible-reported";

interface CachedStarEntry {
  readonly status: RepositoryStarStatus;
  readonly updatedAtMs: number;
}

const starCacheByEnv = new Map<string, CachedStarEntry>();
const inFlightStatusFetchByEnv = new Map<string, Promise<RepositoryStarStatus | null>>();
const attemptedPassiveFetchByEnv = new Set<string>();
const cacheListeners = new Set<() => void>();
let authEpoch = 0;
let askedInSession = false;
let eligibleReportedInSession = false;
let skippedReportedInSession = false;
let inFlightEligibleReport: Promise<boolean> | null = null;

function emitCacheChange(): void {
  for (const listener of cacheListeners) listener();
}

function subscribeStarCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

function cacheKeyFor(environmentId?: EnvironmentId | null): string {
  return environmentId ?? readPrimaryEnvironmentDescriptor()?.environmentId ?? PRIMARY_CACHE_KEY;
}

// Clear cached star state whenever GitHub sign-in/sign-out happens on any computer.
subscribeSourceControlAuthChanges((environmentId) => {
  authEpoch += 1;
  if (environmentId === null) {
    starCacheByEnv.clear();
    inFlightStatusFetchByEnv.clear();
    attemptedPassiveFetchByEnv.clear();
  } else {
    starCacheByEnv.delete(environmentId);
    inFlightStatusFetchByEnv.delete(environmentId);
    attemptedPassiveFetchByEnv.delete(environmentId);
    if (readPrimaryEnvironmentDescriptor()?.environmentId === environmentId) {
      starCacheByEnv.delete(PRIMARY_CACHE_KEY);
      inFlightStatusFetchByEnv.delete(PRIMARY_CACHE_KEY);
      attemptedPassiveFetchByEnv.delete(PRIMARY_CACHE_KEY);
    }
  }
  emitCacheChange();
});

export function readCachedRepositoryStarStatus(
  environmentId?: EnvironmentId | null,
): RepositoryStarStatus | null {
  return starCacheByEnv.get(cacheKeyFor(environmentId))?.status ?? null;
}

export function setCachedRepositoryStarStatus(
  status: RepositoryStarStatus,
  environmentId?: EnvironmentId | null,
): void {
  starCacheByEnv.set(cacheKeyFor(environmentId), { status, updatedAtMs: Date.now() });
  emitCacheChange();
}

export function resetGitHubStarCacheForTests(): void {
  authEpoch += 1;
  askedInSession = false;
  eligibleReportedInSession = false;
  skippedReportedInSession = false;
  inFlightEligibleReport = null;
  starCacheByEnv.clear();
  inFlightStatusFetchByEnv.clear();
  attemptedPassiveFetchByEnv.clear();
  try {
    window.localStorage.removeItem(ELIGIBLE_REPORTED_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
  emitCacheChange();
}

/**
 * Extracts the active github.com account login from already-loaded source
 * control discovery data without launching a new `gh` subprocess.
 */
export function extractActiveGitHubLoginFromDiscovery(
  discovery: SourceControlDiscoveryResult | null | undefined,
): string | null {
  const github = discovery?.sourceControlProviders.find((provider) => provider.kind === "github");
  if (!github || github.status !== "available") return null;

  const accounts = github.auth.accounts ?? [];
  const activeCloud = accounts.find(
    (entry) =>
      entry.host.toLowerCase() === "github.com" &&
      entry.status === "authenticated" &&
      entry.active !== false &&
      Option.isSome(entry.account),
  );
  if (activeCloud && Option.isSome(activeCloud.account)) {
    return activeCloud.account.value;
  }

  if (
    github.auth.status === "authenticated" &&
    Option.isSome(github.auth.account) &&
    (!Option.isSome(github.auth.host) || github.auth.host.value.toLowerCase() === "github.com")
  ) {
    return github.auth.account.value;
  }

  return null;
}

/**
 * Passive view of GitHub star and sponsor state for UI surfaces (empty states,
 * Settings, command palette) without firing `gh` subprocesses on render.
 */
export function useGitHubStarSurfaceState(): {
  readonly starred: boolean;
  readonly sponsoring: boolean;
  readonly isOwner: boolean;
  readonly login: string | null;
  readonly environmentId: EnvironmentId | null;
} {
  const promptStatus = useSettings((settings) => settings.githubStarPromptStatus);
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const environmentId = primaryDescriptor?.environmentId ?? null;
  const hasPrimary =
    environmentId !== null || (typeof window !== "undefined" && Boolean(window.desktopBridge));
  const sessionAccess = usePrimarySessionAccess(hasPrimary);
  const isOwner = sessionAccess.role === "owner";

  // Passive read of the already-populated discovery atom (does not trigger refresh).
  const discovery = useAtomValue(sourceControlDiscoveryStateAtom("primary"));
  const cached = useSyncExternalStore(
    subscribeStarCache,
    () => (isOwner ? readCachedRepositoryStarStatus(environmentId) : null),
    () => null,
  );

  const starred = cached?.status === "signedIn" ? cached.starred : promptStatus === "starred";
  const sponsoring = cached?.status === "signedIn" && cached.sponsoring === true;

  let login: string | null = null;
  if (isOwner) {
    if (cached !== null) {
      login = cached.status === "signedIn" ? cached.login : null;
    } else {
      login = extractActiveGitHubLoginFromDiscovery(discovery.data);
    }
  }

  return { starred, sponsoring, isOwner, login, environmentId };
}

/**
 * Queries the owner's server for GitHub star and sponsor status and caches the
 * result, deduplicating concurrent calls for the same computer. Returns `null`
 * when the server cannot be reached or rejects the RPC so callers can skip
 * prompting without saving a permanent dismissal.
 */
export async function fetchRepositoryStarStatus(
  environmentId?: EnvironmentId | null,
): Promise<RepositoryStarStatus | null> {
  const server = readSourceControlServer(environmentId ? { environmentId } : undefined);
  if (!server) return null;
  const key = cacheKeyFor(environmentId);
  const existing = inFlightStatusFetchByEnv.get(key);
  if (existing) return existing;

  const epoch = authEpoch;
  const request = (async (): Promise<RepositoryStarStatus | null> => {
    try {
      const status = await server.getRepositoryStarStatus();
      if (epoch !== authEpoch) return null;
      setCachedRepositoryStarStatus(status, environmentId);
      if (status.status === "signedIn" && status.starred) {
        void (async () => {
          const hydrated = await ensureClientSettingsHydrated();
          if (hydrated) {
            const settings = getClientSettings();
            if (
              settings.githubStarPromptStatus === "pending" &&
              (eligibleReportedInSession ||
                readStoredEligibleReported() ||
                inFlightEligibleReport !== null ||
                (!isMobileLayoutNow() && isGitHubStarProgressEligible(settings.githubStarProgress)))
            ) {
              void reportGitHubStarPromptSkipped(environmentId);
            }
          }
          await markGitHubStarStatus("starred");
        })();
      }
      return status;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inFlightStatusFetchByEnv.get(key) === request) {
      inFlightStatusFetchByEnv.delete(key);
    }
  });

  inFlightStatusFetchByEnv.set(key, request);
  return request;
}

/**
 * Triggers at most one background star/sponsor lookup per computer per session
 * (reset on GitHub auth changes) once the server is reachable, so existing
 * sponsors and stars show accurately without spawning repeated `gh` checks.
 */
export function ensureRepositoryStarStatusLoaded(environmentId?: EnvironmentId | null): void {
  const key = cacheKeyFor(environmentId);
  if (
    starCacheByEnv.has(key) ||
    attemptedPassiveFetchByEnv.has(key) ||
    inFlightStatusFetchByEnv.has(key)
  ) {
    return;
  }
  const server = readSourceControlServer(environmentId ? { environmentId } : undefined);
  if (!server) return;
  attemptedPassiveFetchByEnv.add(key);
  void fetchRepositoryStarStatus(environmentId);
}

/** Keeps a mounted owner surface loaded across initial connect and GitHub account switches. */
export function useEnsureGitHubStarStatus(options: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
}): void {
  useEffect(() => {
    if (!options.enabled) return;
    ensureRepositoryStarStatusLoaded(options.environmentId);
    return subscribeSourceControlAuthChanges(() => {
      ensureRepositoryStarStatusLoaded(options.environmentId);
    });
  }, [options.enabled, options.environmentId]);
}

function supportsGitHubStarTelemetry(environmentId?: EnvironmentId | null): boolean {
  const primary = readPrimaryEnvironmentDescriptor();
  const descriptor = environmentId
    ? primary?.environmentId === environmentId
      ? primary
      : readEnvironmentDescriptor(environmentId)
    : primary;
  // When no descriptor is mounted (e.g. direct localApi test stubs), rely on
  // whether the server handle exposes `recordGitHubStarEvent`.
  if (!descriptor) return true;
  return descriptor.capabilities.githubStarTelemetry === true;
}

/**
 * Best-effort anonymous GitHub star/sponsor telemetry sent to the connected
 * server. Never throws or blocks user actions, and skips older servers that do
 * not advertise `githubStarTelemetry`.
 */
export async function recordGitHubStarEvent(
  event: GitHubStarTelemetryEvent,
  environmentId?: EnvironmentId | null,
): Promise<boolean> {
  if (!supportsGitHubStarTelemetry(environmentId)) return false;
  const server = readSourceControlServer(environmentId ? { environmentId } : undefined);
  if (!server || typeof server.recordGitHubStarEvent !== "function") return false;
  try {
    await server.recordGitHubStarEvent(event);
    return true;
  } catch {
    return false;
  }
}

function readStoredEligibleReported(): boolean {
  try {
    return window.localStorage.getItem(ELIGIBLE_REPORTED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredEligibleReported(): void {
  try {
    window.localStorage.setItem(ELIGIBLE_REPORTED_STORAGE_KEY, "1");
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Records `prompt_eligible` at most once per client across windows and
 * restarts, only marking local storage after the server accepts the event.
 */
export async function reportGitHubStarPromptEligible(
  environmentId?: EnvironmentId | null,
): Promise<boolean> {
  if (eligibleReportedInSession || readStoredEligibleReported()) return true;
  if (!supportsGitHubStarTelemetry(environmentId)) return false;
  if (inFlightEligibleReport !== null) return inFlightEligibleReport;
  const request = withNamedLock(STAR_PROMPT_ELIGIBLE_LOCK, async () => {
    if (eligibleReportedInSession || readStoredEligibleReported()) return true;
    const sent = await recordGitHubStarEvent({ kind: "prompt_eligible" }, environmentId);
    if (!sent) return false;
    eligibleReportedInSession = true;
    writeStoredEligibleReported();
    return true;
  }).finally(() => {
    if (inFlightEligibleReport === request) {
      inFlightEligibleReport = null;
    }
  });
  inFlightEligibleReport = request;
  return request;
}

/**
 * Records `prompt_skipped_already_starred` at most once per session when an
 * eligible pending prompt is suppressed by an already-starred status lookup.
 */
export async function reportGitHubStarPromptSkipped(
  environmentId?: EnvironmentId | null,
): Promise<boolean> {
  if (skippedReportedInSession) return true;
  skippedReportedInSession = true;
  const sent = await recordGitHubStarEvent(
    { kind: "prompt_skipped_already_starred" },
    environmentId,
  );
  if (!sent) {
    skippedReportedInSession = false;
  }
  return sent;
}

/**
 * Stars Threadlines on GitHub via the owner's server using the explicitly
 * shown account login. Updates local cache and client settings on completion.
 */
export async function starThreadlinesRepository(input: {
  readonly login: string;
  readonly environmentId?: EnvironmentId | null;
  readonly placement?: GitHubStarPlacement;
  readonly retry?: boolean;
}): Promise<StarRepositoryResult> {
  const server = readSourceControlServer(
    input.environmentId ? { environmentId: input.environmentId } : undefined,
  );
  if (!server) {
    return {
      status: "unavailable",
      reason: "This computer is not connected. Open GitHub to star instead.",
    };
  }
  try {
    const result = await server.starRepository({
      login: input.login,
      ...(input.placement !== undefined ? { placement: input.placement } : {}),
      ...(input.retry ? { retry: true } : {}),
    });
    if (result.status === "starred") {
      const existing = readCachedRepositoryStarStatus(input.environmentId);
      const sponsoring =
        existing?.status === "signedIn" &&
        existing.login.toLowerCase() === result.login.toLowerCase()
          ? existing.sponsoring
          : undefined;
      setCachedRepositoryStarStatus(
        {
          status: "signedIn",
          login: result.login,
          starred: true,
          ...(sponsoring !== undefined ? { sponsoring } : {}),
        },
        input.environmentId,
      );
      await markGitHubStarStatus("starred");
    } else if (result.status === "accountMismatch") {
      setCachedRepositoryStarStatus(
        { status: "signedIn", login: result.activeLogin, starred: false },
        input.environmentId,
      );
    } else if (result.status === "signedOut" || result.status === "noGitHubCli") {
      setCachedRepositoryStarStatus({ status: result.status }, input.environmentId);
    }
    return result;
  } catch {
    return {
      status: "unavailable",
      reason: "Could not reach this computer. Open GitHub to star instead.",
    };
  }
}

async function withNamedLock<T>(lockName: string, task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return task();
  return locks.request(lockName, task);
}

async function withStarPromptClaimLock<T>(task: () => Promise<T>): Promise<T> {
  return withNamedLock(STAR_PROMPT_CLAIM_LOCK, task);
}

/**
 * Records newly completed turns atomically once durable client settings have
 * loaded successfully.
 */
export async function recordGitHubStarCompletedTurns(
  turnKeys: ReadonlyArray<string>,
): Promise<boolean> {
  if (turnKeys.length === 0) return false;
  const hydrated = await ensureClientSettingsHydrated();
  if (!hydrated) return false;
  if (getClientSettings().githubStarPromptStatus !== "pending") return false;

  try {
    await updateClientSettingsAndPersist({ githubStarProgress: { turnKeys } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this window may ask for a star today. Never twice in one run of the
 * app: a prompt left open overnight is still there to answer.
 */
export function canAskForGitHubStarNow(): boolean {
  return (
    !askedInSession &&
    canAskForGitHubStarOn(getClientSettings(), formatLocalCalendarDay(new Date()))
  );
}

/**
 * Atomically uses one ask across tabs/windows, so only one window displays the
 * prompt. Resolves to null when there is no ask left for today.
 */
export async function claimGitHubStarPrompt(): Promise<{ readonly repeat: boolean } | null> {
  const hydrated = await ensureClientSettingsHydrated();
  if (!hydrated) return null;

  try {
    return await withStarPromptClaimLock(async () => {
      const current =
        (await ensureLocalApi().persistence.getClientSettings()) ?? getClientSettings();
      const day = formatLocalCalendarDay(new Date());
      if (askedInSession || !canAskForGitHubStarOn(current, day)) return null;
      const before = current.githubStarPromptStatus;
      await updateClientSettingsAndPersist({
        githubStarPromptStatus: gitHubStarStatusAfterAsk(before),
        githubStarPromptLastDay: day,
      });
      askedInSession = true;
      return { repeat: before !== "pending" };
    });
  } catch {
    return null;
  }
}

/** Monotonically advances the client star status (`dismissed` or `starred`). */
export async function markGitHubStarStatus(
  status: Extract<GitHubStarPromptStatus, "dismissed" | "starred">,
): Promise<void> {
  const hydrated = await ensureClientSettingsHydrated();
  if (!hydrated) return;
  try {
    await updateClientSettingsAndPersist({ githubStarPromptStatus: status });
  } catch {
    // Non-fatal: in-memory state still reflects the change for this session.
  }
}

/**
 * Opens the Threadlines GitHub repo directly on desktop after an asynchronous
 * failure. On plain web, returns false so callers show a fresh-tap anchor
 * (avoids popup blockers and `window.open(..., "noopener")` returning null).
 */
export function tryOpenGitHubRepositoryAfterAsync(): boolean {
  if (typeof window === "undefined") return false;
  if (window.desktopBridge) {
    openExternalUrl(THREADLINES_GITHUB_URL);
    return true;
  }
  return false;
}

/** Lazily runs the celebratory confetti burst after a confirmed star. */
export function celebrateGitHubStar(origin?: { readonly x: number; readonly y: number }): void {
  void import("./confettiBurst")
    .then(({ launchConfettiBurst }) => launchConfettiBurst(origin))
    .catch(() => undefined);
}

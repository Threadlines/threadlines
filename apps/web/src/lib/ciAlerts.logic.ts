/**
 * Failed CI runs as every connected computer reports them, brought together:
 * one list, one notice per failure, and what the user did on one computer
 * (looked at a failure, flipped a repository's switch) passed on to the ones
 * that missed it. No environment or screen code; ciAlerts.ts supplies both.
 *
 * Passing on settles by itself: "seen" only ever turns on and the newest
 * switch choice wins, so a second client doing the same sends what the first
 * did. Each thing goes to a computer once while it stays connected, and again
 * only after a send failed and the computer has reported since.
 */
import type {
  CiAlertsSnapshot,
  CiAlertsUpdateInput,
  CiFailure,
  EnvironmentId,
} from "@threadlines/contracts";

import type { CiAlertsView } from "./ciAlertsStore";

/** A failure older than this is listed, not announced. */
export const CI_ANNOUNCE_MAX_AGE_MS = 60 * 60_000;
/** The most failure ids one `ci.updateAlerts` call takes. */
const SEEN_BATCH = 500;

interface RepositoryRef {
  readonly host: string;
  readonly repository: string;
}

interface SwitchChoice {
  readonly enabled: boolean;
  readonly changedAt: string;
}

interface Computer {
  snapshot: CiAlertsSnapshot;
  connected: boolean;
  /** Passed on since it connected, so nothing goes twice. */
  readonly sentSeen: Set<string>;
  readonly sentChoices: Map<string, string>;
}

export interface CiAlertsDeps {
  readonly send: (environmentId: EnvironmentId, input: CiAlertsUpdateInput) => Promise<unknown>;
  readonly publish: (view: CiAlertsView) => void;
  readonly announce: (failure: CiFailure) => void;
  /** Takes back an announcement: the failure was seen or fixed. */
  readonly withdraw: (failureId: string) => void;
  /** Whether the user is looking at this run right now. */
  readonly isWatching: (failure: CiFailure) => boolean;
  readonly now: () => number;
}

function repositoryKey(ref: RepositoryRef): string {
  return `${ref.host}/${ref.repository}`.toLowerCase();
}

/** When a choice was made; a default, or a time that doesn't parse, loses to any other. */
function choiceTime(changedAt: string | null | undefined): number {
  const time = changedAt ? Date.parse(changedAt) : Number.NaN;
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** The app's address of a failed run. */
export function ciRunPath(failure: RepositoryRef & { readonly runId: string }): string {
  return ["/ci", failure.host, ...failure.repository.split("/"), failure.runId]
    .map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
    .join("/");
}

/**
 * What failed, by name. A run's title says more than its workflow when it
 * starts with the workflow's name ("Desktop Release nightly"); otherwise it is
 * usually a commit message.
 */
export function ciFailureName(failure: Pick<CiFailure, "title" | "workflowName">): string {
  return failure.title.startsWith(`${failure.workflowName} `)
    ? failure.title
    : failure.workflowName;
}

export function createCiAlerts(deps: CiAlertsDeps) {
  const computers = new Map<EnvironmentId, Computer>();
  /** Every failure any computer called seen, or that was looked at here. */
  const seen = new Set<string>();
  /** The newest choice for each repository's switch. */
  const choices = new Map<string, SwitchChoice>();
  /** Failures that had their notice, or were already there when a computer first reported. */
  const announced = new Set<string>();
  const showing = new Set<string>();

  function takeChoices(snapshot: CiAlertsSnapshot) {
    for (const { enabled, changedAt, ...ref } of snapshot.repositories) {
      const key = repositoryKey(ref);
      if (changedAt === null) continue;
      if (choiceTime(changedAt) > choiceTime(choices.get(key)?.changedAt)) {
        choices.set(key, { enabled, changedAt });
      }
    }
  }

  function mergedFailures(): CiFailure[] {
    const byId = new Map<string, CiFailure>();
    const watchedNow = new Set<string>();
    for (const { connected, snapshot } of computers.values()) {
      if (!connected) continue;
      for (const entry of snapshot.repositories) {
        if (entry.enabled) watchedNow.add(repositoryKey(entry));
      }
    }
    for (const { connected, snapshot } of computers.values()) {
      for (const failure of snapshot.failures) {
        // One that left may not know it was fixed since; a connected one does.
        if (!connected && watchedNow.has(repositoryKey(failure))) continue;
        const other = byId.get(failure.id);
        byId.set(failure.id, {
          ...(other ?? failure),
          job: other?.job ?? failure.job,
          announce: failure.announce || other?.announce === true,
          seen: seen.has(failure.id),
        });
      }
    }
    return [...byId.values()].toSorted(
      (left, right) => Date.parse(right.failedAt) - Date.parse(left.failedAt),
    );
  }

  function mergedRepositories(): CiAlertsView["repositories"] {
    const byKey = new Map<string, CiAlertsView["repositories"][number]>();
    for (const { snapshot } of computers.values()) {
      for (const { host, repository, enabled } of snapshot.repositories) {
        const key = repositoryKey({ host, repository });
        const other = byKey.get(key);
        byKey.set(key, {
          host: other?.host ?? host,
          repository: other?.repository ?? repository,
          // Until the user chooses, one computer that watches it is enough to alert.
          enabled: choices.get(key)?.enabled ?? (enabled || other?.enabled === true),
        });
      }
    }
    return [...byKey.values()];
  }

  /** Announces what is new, shows the result and passes on what a computer missed. */
  function settle() {
    let failures = mergedFailures();
    for (const failure of failures) {
      if (failure.seen) continue;
      if (deps.isWatching(failure)) {
        seen.add(failure.id);
        continue;
      }
      if (
        !failure.announce ||
        announced.has(failure.id) ||
        deps.now() - Date.parse(failure.failedAt) >= CI_ANNOUNCE_MAX_AGE_MS ||
        choices.get(repositoryKey(failure))?.enabled === false
      ) {
        continue;
      }
      announced.add(failure.id);
      showing.add(failure.id);
      deps.announce(failure);
    }
    failures = failures.map((failure) => ({ ...failure, seen: seen.has(failure.id) }));
    const unseen = new Set(failures.filter((failure) => !failure.seen).map(({ id }) => id));
    for (const id of showing) {
      if (unseen.has(id)) continue;
      showing.delete(id);
      deps.withdraw(id);
    }
    deps.publish({ failures, repositories: mergedRepositories() });
    for (const environmentId of computers.keys()) passOn(environmentId);
  }

  /** Sends, and calls `undo` when it failed. Tries again only if the computer reported meanwhile. */
  function send(
    environmentId: EnvironmentId,
    computer: Computer,
    input: CiAlertsUpdateInput,
    undo: () => void,
  ) {
    const reported = computer.snapshot;
    void deps.send(environmentId, input).catch(() => {
      undo();
      if (computer.snapshot !== reported) passOn(environmentId);
    });
  }

  function passOn(environmentId: EnvironmentId) {
    const computer = computers.get(environmentId);
    if (!computer?.connected) return;
    const missed = computer.snapshot.failures
      .filter(({ id, ...failure }) => !failure.seen && seen.has(id) && !computer.sentSeen.has(id))
      .map(({ id }) => id);
    for (let start = 0; start < missed.length; start += SEEN_BATCH) {
      const ids = missed.slice(start, start + SEEN_BATCH);
      for (const id of ids) computer.sentSeen.add(id);
      send(environmentId, computer, { seen: ids }, () => {
        for (const id of ids) computer.sentSeen.delete(id);
      });
    }
    for (const { host, repository, changedAt } of computer.snapshot.repositories) {
      const key = repositoryKey({ host, repository });
      const choice = choices.get(key);
      if (choice === undefined || choiceTime(changedAt) >= choiceTime(choice.changedAt)) continue;
      if (computer.sentChoices.get(key) === choice.changedAt) continue;
      computer.sentChoices.set(key, choice.changedAt);
      send(environmentId, computer, { watch: { host, repository, ...choice } }, () => {
        if (computer.sentChoices.get(key) === choice.changedAt) computer.sentChoices.delete(key);
      });
    }
  }

  return {
    settle,

    receive(environmentId: EnvironmentId, snapshot: CiAlertsSnapshot) {
      const known = computers.get(environmentId);
      if (known === undefined) {
        // It failed before this app was there to hear it: the dot says so, no notice.
        for (const { id } of snapshot.failures) announced.add(id);
        computers.set(environmentId, {
          snapshot,
          connected: true,
          sentSeen: new Set(),
          sentChoices: new Map(),
        });
      } else {
        known.snapshot = snapshot;
        known.connected = true;
        // One that left the list and comes back later has to be told again.
        const listed = new Set(snapshot.failures.map(({ id }) => id));
        for (const id of known.sentSeen) if (!listed.has(id)) known.sentSeen.delete(id);
      }
      for (const failure of snapshot.failures) if (failure.seen) seen.add(failure.id);
      takeChoices(snapshot);
      settle();
    },

    /** Its last report stays, so the dot doesn't blink through a reconnect. */
    disconnected(environmentId: EnvironmentId) {
      const computer = computers.get(environmentId);
      if (computer === undefined) return;
      computer.connected = false;
      computer.sentSeen.clear();
      computer.sentChoices.clear();
      settle();
    },

    /** Lets go of computers removed from the app. */
    keepOnly(known: ReadonlySet<EnvironmentId>) {
      const removed = [...computers.keys()].filter((id) => !known.has(id));
      if (removed.length === 0) return;
      for (const id of removed) computers.delete(id);
      settle();
    },

    markSeen(ids: ReadonlyArray<string>) {
      const fresh = ids.filter((id) => !seen.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) seen.add(id);
      settle();
    },

    /** Resolves once a computer took it; the others get it when they next report. */
    async setEnabled(input: RepositoryRef & { readonly enabled: boolean }): Promise<void> {
      const key = repositoryKey(input);
      const before = choices.get(key);
      const targets = [...computers].flatMap(([environmentId, computer]) => {
        const repository = computer.connected
          ? computer.snapshot.repositories.find((entry) => repositoryKey(entry) === key)
          : undefined;
        return repository ? [{ environmentId, computer, repository }] : [];
      });
      if (targets.length === 0) {
        throw new Error("No connected computer has this repository.");
      }
      const choice: SwitchChoice = {
        enabled: input.enabled,
        // Always the newest, also after a device whose clock runs ahead chose.
        changedAt: new Date(Math.max(deps.now(), choiceTime(before?.changedAt) + 1)).toISOString(),
      };
      choices.set(key, choice);
      for (const { computer } of targets) computer.sentChoices.set(key, choice.changedAt);
      settle();
      const results = await Promise.allSettled(
        targets.map(({ environmentId, computer, repository: { host, repository } }) =>
          deps
            .send(environmentId, { watch: { host, repository, ...choice } })
            .catch((error: unknown) => {
              if (computer.sentChoices.get(key) === choice.changedAt) {
                computer.sentChoices.delete(key);
              }
              throw error;
            }),
        ),
      );
      const failed = results.filter((result) => result.status === "rejected");
      if (failed.length < results.length) return;
      if (choices.get(key) === choice) {
        // Nobody took it: back to what the computers say.
        if (before === undefined) choices.delete(key);
        else choices.set(key, before);
        for (const { snapshot } of computers.values()) takeChoices(snapshot);
        settle();
      }
      throw failed[0]!.reason;
    },
  };
}

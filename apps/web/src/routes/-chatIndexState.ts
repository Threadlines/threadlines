import type { EnvironmentId } from "@threadlines/contracts";

import type { SavedEnvironmentRuntimeState } from "../environments/runtime";
import type { EnvironmentState } from "../store";

interface HostedStaticSavedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disconnectedByUser?: boolean;
}

export type HostedStaticIndexState =
  | { readonly kind: "unpaired" }
  /** The user disconnected every computer: each is offered back. */
  | { readonly kind: "disconnected"; readonly environmentIds: readonly EnvironmentId[] }
  | { readonly kind: "loading"; readonly label: string | null }
  | {
      readonly kind: "connection-error";
      readonly label: string | null;
      readonly message: string | null;
    }
  | { readonly kind: "ready" };

export type ChatIndexState =
  | HostedStaticIndexState
  /** A directly paired browser waiting on its own first workspace snapshot. */
  | { readonly kind: "workspace-loading" };

/**
 * Which surface `/` shows, for both ways of reaching this app: the hosted phone
 * app (which depends on a saved desktop) and a browser paired straight to a
 * computer.
 *
 * The shared rule is that an empty project list only means "nothing here" once
 * a workspace snapshot has actually arrived. Before that, showing the cold-start
 * empty state tells a device that just finished pairing to start its first
 * thread, a second before its existing projects and threads appear.
 */
export function deriveChatIndexState(
  input: {
    readonly hostedStatic: boolean;
    /** Whether the primary environment has applied a shell snapshot. */
    readonly bootstrapComplete: boolean;
  } & Parameters<typeof deriveHostedStaticIndexState>[0],
): ChatIndexState {
  if (input.hostedStatic) {
    return deriveHostedStaticIndexState(input);
  }

  return input.bootstrapComplete ? { kind: "ready" } : { kind: "workspace-loading" };
}

export function deriveHostedStaticIndexState(input: {
  readonly savedEnvironments: ReadonlyArray<HostedStaticSavedEnvironment>;
  readonly savedEnvironmentRuntimeById: Record<string, SavedEnvironmentRuntimeState | undefined>;
  readonly environmentStateById: Record<string, EnvironmentState | undefined>;
  readonly projectCount: number;
}): HostedStaticIndexState {
  if (input.savedEnvironments.length === 0) {
    return { kind: "unpaired" };
  }
  // One the user disconnected has nothing to load, so it holds nothing up.
  const savedEnvironments = input.savedEnvironments.filter(
    (environment) => environment.disconnectedByUser !== true,
  );
  if (savedEnvironments.length === 0) {
    return {
      kind: "disconnected",
      environmentIds: input.savedEnvironments.map((environment) => environment.environmentId),
    };
  }

  if (input.projectCount > 0) {
    return { kind: "ready" };
  }

  const firstError = savedEnvironments.find((environment) => {
    const runtime = input.savedEnvironmentRuntimeById[environment.environmentId];
    return runtime?.connectionState === "error" || Boolean(runtime?.lastError);
  });

  if (firstError) {
    const runtime = input.savedEnvironmentRuntimeById[firstError.environmentId];
    return {
      kind: "connection-error",
      label: firstError.label || null,
      message: runtime?.lastError ?? null,
    };
  }

  const hasPendingBootstrap = savedEnvironments.some((environment) => {
    const environmentState = input.environmentStateById[environment.environmentId];
    return environmentState?.bootstrapComplete !== true;
  });

  if (hasPendingBootstrap) {
    return {
      kind: "loading",
      label: savedEnvironments[0]?.label || null,
    };
  }

  return { kind: "ready" };
}

export type HostedStaticThreadRouteState =
  | { readonly kind: "loading"; readonly label: string | null }
  /** The address names a computer this browser isn't paired with. */
  | { readonly kind: "link-not-paired"; readonly pairedElsewhere: boolean };

/**
 * What a hosted thread address shows until its computer's first workspace
 * snapshot arrives. Only a computer saved in this browser ever sends one, and
 * each browser keeps its own pairings, so an address copied from another
 * browser says it needs pairing here instead of loading forever.
 */
export function deriveHostedStaticThreadRouteState(input: {
  readonly environmentId: EnvironmentId;
  readonly savedEnvironments: ReadonlyArray<HostedStaticSavedEnvironment>;
}): HostedStaticThreadRouteState {
  const saved = input.savedEnvironments.find(
    (environment) => environment.environmentId === input.environmentId,
  );
  return saved
    ? { kind: "loading", label: saved.label || null }
    : { kind: "link-not-paired", pairedElsewhere: input.savedEnvironments.length > 0 };
}

/** What `/` shows once the workspace is ready. */
export type ChatIndexLanding = "redirecting" | "first-run" | "home";

/**
 * The launch visit redirects into work, and keeps loading while that redirect
 * is on its way. Only while it is: a launch that ended without redirecting
 * (no project to open then) is settled, so a project that arrives later shows
 * Home instead of leaving the panel blank. Without projects `/` is the first
 * run, launch or not.
 */
export function resolveChatIndexLanding(input: {
  readonly isLaunchVisit: boolean;
  readonly launchSettled: boolean;
  readonly hasProjects: boolean;
}): ChatIndexLanding {
  if (!input.hasProjects) return "first-run";
  return input.isLaunchVisit && !input.launchSettled ? "redirecting" : "home";
}

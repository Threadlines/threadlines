import { randomUUID } from "node:crypto";
import type { OrchestrationThread } from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";

// A server restart ends tracking. Never tell an agent to wait on an old process.
export const setupProcessId = randomUUID();

export function setupStatus(thread: Pick<OrchestrationThread, "activities" | "worktreePath">) {
  if (!thread.worktreePath) return undefined;
  const activity = thread.activities.findLast((a) => a.kind.startsWith("setup-script."));
  if (!activity || activity.kind === "setup-script.skipped") return undefined;
  const data = activity.payload as Record<string, unknown> | null;
  if (
    typeof data?.worktreePath === "string" &&
    !areFilesystemPathsEqual(data.worktreePath, thread.worktreePath)
  )
    return undefined;
  if (activity.kind === "setup-script.finished") return { status: "finished", exitCode: 0 };
  if (activity.kind === "setup-script.failed")
    return {
      status: "failed",
      ...(typeof data?.exitCode === "number" ? { exitCode: data.exitCode } : {}),
      ...(typeof data?.detail === "string" ? { detail: data.detail } : {}),
    };
  if (data?.setupProcessId !== setupProcessId || data.tracked === false)
    return { status: "unknown" };
  return { status: activity.kind === "setup-script.requested" ? "starting" : "running" };
}

/** Whether the worktree's setup script is about to run or running. */
export function isSettingUp(thread: Pick<OrchestrationThread, "activities" | "worktreePath">) {
  const status = setupStatus(thread)?.status;
  return status === "starting" || status === "running";
}

/** Since when the worktree has gone without a finished setup, or null when it hasn't. */
export function setupIncompleteSince(
  thread: Pick<OrchestrationThread, "activities" | "worktreePath">,
): string | null {
  if (!isSettingUp(thread) && setupStatus(thread)?.status !== "failed") return null;
  return thread.activities.findLast((a) => a.kind.startsWith("setup-script."))?.createdAt ?? null;
}

/** Cleanup removed the agent's packages while it was away, and no setup script put them back. */
function needsInstallAfterRestore(thread: OrchestrationThread) {
  const last = thread.activities.findLast((a) => a.kind.startsWith("setup-script."));
  if (last?.kind !== "setup-script.skipped" || !thread.worktreePath) return false;
  const data = last.payload as Record<string, unknown> | null;
  return (
    data?.clearedPackages === true &&
    typeof data.worktreePath === "string" &&
    areFilesystemPathsEqual(data.worktreePath, thread.worktreePath) &&
    !thread.messages.some((m) => m.role === "assistant" && m.createdAt > last.createdAt)
  );
}

/** `packagesGone`: cleanup cleared them from the worktree, and they aren't back yet. */
export function setupContext(thread: OrchestrationThread, packagesGone = false) {
  if (packagesGone && !isSettingUp(thread))
    return "This worktree's installed packages were cleared while it was idle, and its build files may be gone too. Install packages again before running builds, tests or checks.";
  if (needsInstallAfterRestore(thread))
    return "This worktree was cleaned up while idle and has just been restored. Its installed packages are gone, and so is any build output. Install packages again before running builds, tests or checks.";
  const result = setupStatus(thread);
  if (!result) return undefined;
  if (result.status === "running" || result.status === "starting") {
    return (
      "Worktree setup is " +
      result.status +
      ". Keep working on independent tasks. Check setup_status before installing dependencies or running checks to avoid a duplicate install."
    );
  }
  const last = thread.activities.findLast((a) => a.kind.startsWith("setup-script."));
  if (!last || thread.messages.some((m) => m.role === "assistant" && m.createdAt > last.createdAt))
    return undefined;
  if (result.status === "unknown")
    return "Worktree setup was requested but its outcome is unknown. Check the checkout before installing dependencies.";
  return result.status === "finished"
    ? "Worktree setup completed successfully."
    : "Worktree setup failed" +
        (result.exitCode !== undefined ? " with exit code " + result.exitCode : "") +
        ". Use setup_status for details.";
}

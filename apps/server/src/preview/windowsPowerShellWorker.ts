/**
 * Re-exports the shared idle-exiting Windows PowerShell worker from
 * `@threadlines/shared/windowsPowerShellWorker`.
 */
export {
  parseWindowsProcessSnapshotTable,
  readWindowsProcessNameFast,
  readWindowsProcessSnapshot,
  readWindowsServerTreeDiagnosticsJson,
  runWindowsPowerShellQuery,
  teardownWindowsPowerShellWorker,
  type WindowsProcessSnapshotEntry,
} from "@threadlines/shared/windowsPowerShellWorker";

/**
 * Longer than the 30 seconds a watcher gives PowerShell to start on Windows
 * (`windowsJob.ts`), since no script starts before that.
 */
export const WAIT_MS = 45_000;

/** Room for one such slow start and the other waits of a test. */
export const TEST_TIMEOUT_MS = 120_000;

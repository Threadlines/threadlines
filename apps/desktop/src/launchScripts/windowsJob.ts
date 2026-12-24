/** Windows ends a job's programs together with it, however the process that holds it ends. */
import {
  runWindowsPowerShellQuery,
  teardownWindowsPowerShellWorker,
} from "@threadlines/shared/windowsPowerShellWorker";

/** Generous, since a busy computer can take long to start PowerShell and only the scripts wait. */
const TIMEOUT_MS = 30_000;

// Node can't call these, so PowerShell makes the job and hands it over.
const JOB_FUNCTIONS = [
  "IntPtr CreateJobObject(IntPtr security, IntPtr name)",
  "bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, int size)",
  "bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint options)",
  "bool AssignProcessToJobObject(IntPtr job, IntPtr process)",
]
  .map((declaration) => `[DllImport("kernel32.dll")] public static extern ${declaration};`)
  .join(" ");

const JOIN_JOB_SCRIPT = [
  `$job = Add-Type -Namespace Threadlines -Name Job -PassThru -MemberDefinition '${JOB_FUNCTIONS}'`,
  `$holder = (Get-Process -Id ${process.pid}).Handle`,
  "$self = (Get-Process -Id $PID).Handle",
  "$handle = $job::CreateJobObject(0, 0)",
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows, with its flags at byte 16:
  // KILL_ON_JOB_CLOSE, and BREAKAWAY_OK for a program that asks to run on its own.
  "$limits = New-Object byte[] 144",
  "[BitConverter]::GetBytes(0x2800).CopyTo($limits, 16)",
  "$null = $job::SetInformationJobObject($handle, 9, $limits, 144)",
  // PowerShell's own handle closes with it, so the holder needs one before it joins.
  "$copy = [IntPtr]::Zero",
  "if ($job::DuplicateHandle($self, $handle, $holder, [ref]$copy, 0, $false, 2)) { $null = $job::AssignProcessToJobObject($handle, $holder) }",
].join("; ");

/**
 * Has Windows end every program this process starts from now on, and all that
 * those start, as soon as this process ends. Does nothing where PowerShell is
 * locked down or takes too long, and on other systems.
 */
export async function endProgramsWithThisProcess(): Promise<void> {
  if (process.platform !== "win32") return;
  await runWindowsPowerShellQuery(JOIN_JOB_SCRIPT, TIMEOUT_MS);
  teardownWindowsPowerShellWorker();
}

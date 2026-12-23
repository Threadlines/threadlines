# Storage in Fleet

Status: built. This is the plan it was built from, updated where the build went another way. "What the build changed" lists those places.

## Goal

Show what fills each computer's disk, clear what is safe to clear, and do it from any computer in the fleet. The design: a free-space line in the Computers list, a Storage section on the computer's page, and a Storage page with a used-space bar, "Safe to clear", "Check first" and "Automatic cleanup".

Measured on two development machines in December 2026:

|                                    | Windows PC          | Mac                          |
| ---------------------------------- | ------------------- | ---------------------------- |
| Free on the main drive             | 204 of 1,999 GB     | 185 of 994 GB                |
| Worktrees                          | 193, freeing 239 GB | 393, freeing at least 127 GB |
| Rust `target` folders in worktrees | 211 GB              | not a factor                 |
| Safe to clear as designed          | 118 GB              | 27 GB                        |

This is one build. The steps below are an order of work, not separate releases.

## What the build changed

- **Electron and `.asar` files.** Inside the desktop app, Node's file functions treat an `.asar` file as a folder, so deleting an installed Electron failed. The server uses Node's plain functions for every deletion, and the scan workers turn the `.asar` handling off.
- **Whole worktrees with secrets in tool folders.** Storing a worktree looks for personal files inside its tool folders too, as clearing does.
- **An edited setup script.** A worktree remembers which setup script it ran. If the script changed since, restoring the worktree never starts it by itself. The stored record says `changed` in place of the script's hash.
- **Windows programs, also before storing.** The rename check runs before a whole worktree is stored, not only before a clear.
- **Reviews.** A code review that starts in a stored worktree restores it first, as a message does.
- **A clear that a restart cut short.** The job says so, and the next visit to the page scans again even when the last scan is recent.
- **Caches need proof.** uv's folder must hold its `CACHEDIR.TAG`, and each Playwright browser its `INSTALLATION_COMPLETE`. Anything else stays.
- **The drive offer.** It tries each roomier drive in order and checks the chosen one again when the user accepts.
- **A project someone works in.** While a program, agent or terminal is open in a project folder, its build files are not listed under "Build files in your project folders".
- **Rows after a clear.** Rows share files: a worktree's packages are in the build files row and in the idle worktrees row. So after a clear, Threadlines checks which of those folders are still on disk and builds their rows and lines again from the sizes it has. A worktree that a program started using since the scan leaves the row, and the row says so. When Git can't list everything at that moment, the row says to scan again.
- **Named parts.** The page names every part it wants cleared, also when all are ticked, because the server may know of one more by then. The server refuses a row with parts without that list. Clearing a project's build files also names the folders the scan measured, and a newer one stays.
- **A quieter page.** What fills the disk is a plain list under the bar, without a box. Lists inside rows start closed. A "Check first" row says what is lost and opens to its list and its button, so no Delete button shows at rest. Automatic cleanup is one row without a heading.
- **Server speed during a scan.** Reading 18.3 million files on the Mac took 347 seconds, and the server was never held up for more than 3 ms.

## What existed before

- `WorktreeAutoCleanupSweeper` removes whole worktrees. It requires a clean, unlocked, named branch whose commits are merged. It cannot clear build files and keep the checkout. That operation is new.
- `rebuildableIgnoredPaths.ts` already recognises `node_modules`, `target`, `dist` and tool caches, and looks for keys, databases and `.env` files inside plainly named output folders. Its answer covers the whole worktree: one unknown ignored file rejects everything.
- `measurePathBytes.ts` handles hard links but runs on the server's event loop, stops at 50,000 entries by default, and adds up logical sizes. It cannot see APFS clones.
- `storedWorktrees.ts` and `restoreForTurn` handle missing packages only after a whole worktree was removed and restored. An agent started early, while the user types, skips `restoreForTurn`.
- `readBlockingOwnership` blocks every worktree that a thread owns unless the automatic storage policy released it. That policy has its own 7 or 14 days and keeps recent checkouts, so it cannot serve a 7 day rule as it stands.
- `worktreesDirectory` already puts new worktrees on another drive. The page only needs to offer it.

## Rules that must hold

1. The client sends item IDs from a scan, never paths or commands. The server resolves each path again from its own catalog.
2. Everything is checked again immediately before deletion. If a check fails or cannot run, the item is skipped with a reason.
3. Never follow a symbolic link or junction, in the item or in any folder above it up to the worktree or cache root. Never cross into another mounted volume. Never delete a mount point, drive root, home folder or project root.
4. Never touch tracked, untracked or unrecognised ignored files in a worktree. A folder name alone does not make a folder recognised.
5. Games, documents, photos, messages, other accounts and agent chat history get no delete control.
6. A folder that could not be read shows "Could not read", never 0.
7. File names and paths stay on that computer and the clients connected to it. No telemetry carries them.

## Design

### Scanning

Run the scan in child processes, the way `DictationEngine` starts `dictation-worker`: a hidden `storage-scan-worker` CLI command, forked with `ELECTRON_RUN_AS_NODE` in the desktop app. Lower its priority. Use up to 4 workers. One Node process read about 20,000 files a second on the Mac, so 18 million files in one process would take about 14 minutes. On Windows, under the installed app's own runtime, one process read 18,400 files a second and four read 36,900 together: 2.5 million worktree files in 68 seconds. Those files had been read shortly before, so a first scan may be slower.

- Walk with `lstat` and `{ bigint: true }`, skip links, and use allocated size (`blocks * 512`, which also works on Windows). Windows file IDs do not fit a normal number, so without `bigint` two files can look like one. Count a hard-linked file as freed only when every link is inside the item.
- Walk the default worktree folder, the configured one, and every worktree Git lists for open projects. Moving new worktrees to another drive must not hide the old ones.
- Walk only the catalog's locations. Report the rest of the drive as the difference between used space and measured space.
- On Windows, also size known game launchers and top-level personal folders for the breakdown. Report totals only.
- On macOS, never walk Documents, Desktop, Downloads, Photos, Messages, Trash or `~/Library/Containers`. Reading them can raise permission prompts in Threadlines' name. Show one "Not measured" line. Do not ask for Full Disk Access. This replaces the mockup's separate lines for Photos, Messages and the other account.
- Start a scan when the user opens the Storage page and the last result is over a day old, or when they press Scan again. Skip the automatic one on battery. Never scan on a timer.
- Allow one scan per computer. Save the last result in the state folder. A client that reconnects gets the saved result and current progress.
- The Computers list uses a separate small call that returns only free and total space from `statfs`. It never starts a scan or loads a report. Skip it for older servers and for computers without a direct connection.

**APFS clones.** Node cannot tell when Mac files share space, and here that turns 127 GB into 507 GB. Add a small native helper that sums `ATTR_CMNEXT_PRIVATESIZE` through `getattrlistbulk`. Build, sign and ship it beside `threadlines-computer-use`. Extend `notarize-after-sign.cjs`, which checks only that one helper today, and pass the new path to the server through `DesktopBackendBootstrap`. Without the helper (npm installs, Intel builds that lack it), show worktree sizes as "up to".

Private size alone would make shared packages vanish from the bar, because the pnpm store and the worktrees would both report them as shared. Count worktrees by private size, which is what deleting them frees, and the pnpm store by allocated size. Blocks shared only between worktrees get their own line, "Shared between worktrees", or fall under the rest of the drive when they cannot be measured.

### Clearing build files and keeping the worktree

**What may go.** In-place clearing uses a stricter test than whole-worktree removal. A folder needs its tool's own marker, not only a familiar name:

| Folder                                               | Marker                                                                                                                                             | Skipped when                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `node_modules`                                       | The package manager's state file in the root one, such as `.modules.yaml`, `.package-lock.json` or `.yarn-integrity`. Nested ones follow the root. | `.pnpm_patches` holds anything. pnpm keeps unfinished patch edits there. |
| Rust `target`                                        | `CACHEDIR.TAG` and `.rustc_info.json`                                                                                                              | Its top level holds a file Cargo does not write                          |
| `.venv`, `venv`                                      | `pyvenv.cfg`                                                                                                                                       |                                                                          |
| Tool folders such as `.next`, `.turbo` and `.gradle` | The existing name list                                                                                                                             |                                                                          |

Every folder except `node_modules` is also searched for the personal files `rebuildableIgnoredPaths.ts` knows, plus `gradle.properties`. `dist`, `build`, `coverage` and `test-results` stay, because nothing proves who wrote their contents. The large savings are in `target` and `node_modules`. A file someone placed deep inside `target` or `node_modules` would still go, as it would with `cargo clean` or a fresh install.

**Which worktrees qualify.** Threadlines made it, it is unlocked, it has no uncommitted or untracked files, and it has been idle for 7 days. Idle uses the newest of thread activity, last commit, `HEAD` and index times, and the modified times of the build folders and their first two levels. That last part catches a build run from outside Threadlines. The branch does not need to be merged, and a detached `HEAD` is fine, because the checkout and its commits stay.

Pinned threads, lead threads and threads from another computer stay excluded, as `canStoreThread` does today. Jujutsu workspaces are shown with their size but not cleared, because the ignored-file and restore code works with Git only.

Split the ownership check in `readBlockingOwnership` from the policy that releases owners. Automatic storage keeps its policy. In-place clearing and the "Idle worktrees" row each pass their own list of released owners. All three keep `canStoreThread` and today's protection for shared paths, aliases and nested checkouts.

**What counts as in use.** Sessions, terminals, agent processes and their children, as today. Add a check of the working directory of every process this user runs, on macOS and Linux. Windows does not expose working directories to Node, and a dev server standing in the worktree root does not stop its `node_modules` from being renamed. So on Windows, first rename the worktree folder itself aside and straight back. Windows refuses that while any program stands in the folder or holds something open inside it. It does not refuse for a program that only runs from there: tried on a real PC, the folder moved and everything but the running file was deleted, or everything when the file has a second name in pnpm's store. So also list each process's program file on Windows, and skip a worktree or project that holds one. Opening the file to write is no substitute, because Windows refuses that for every name of a file that runs. A program elsewhere that loaded a library from the folder is still missed. Save the probe in the clearing record first, so startup can put the folder back after a crash. Test this on real Windows before relying on it. If it is not dependable, read working directories through a small native helper. A process that sits elsewhere and opens files only now and then can still be missed. The cost is a failed build, not lost work, because only rebuildable folders move. If a check cannot run, skip the worktree.

**One gate per worktree.** Add a server-wide gate keyed by the worktree's real path. Starting an agent (early starts, standby warm-ups, side answers and reviews included), opening a terminal, running a command, setup and checks each hold it as shared until they have registered as users of the folder. Clearing and whole-worktree storage hold it alone, from the final check until their record is saved and the folders have moved. This also closes a gap in storage today: ownership is checked before the stored record exists, so a turn starting in between sees neither.

Clearing also takes the sweeper's lock and the Git permit that `removeWorktree` uses, so a manual removal, a handoff or a sweep cannot overlap it. Everything takes them in one order: sweeper lock, gate, Git permit. A turn that restores a worktree needs the gate and then the permit, so any other order can deadlock.

**Steps for each worktree:**

1. Take the gate alone and run every check again.
2. Save a clearing record in the state folder and flush it to disk. It holds the worktree path and identity, each folder's path, identity and holding name, whether packages go, and the setup script hash. It is written for build-only clears too.
3. Rename each folder to its holding name beside the worktree, on the same volume, with the root `node_modules` first. Holding names use a reserved prefix that the scanner, the worktree list and the leftover check all skip. Then compare the moved folder's identity with the record. If a link was swapped in and the wrong folder moved, rename it back and stop. If one package folder cannot move, rename the others back, so a monorepo is never left with half its packages. If that fails too, treat the packages as missing.
4. Put the worktree folder's modified time back. The sweeper reads it as activity, so without this a cleared worktree looks new and automatic cleanup waits again.
5. Release the gate, then delete the holding folders.

At startup, go through unfinished records. For each folder, finish the deletion if its holding folder matches the recorded identity, leave it alone if the original is still in place, and report anything else without deleting it. Packages count as missing only if at least one package folder really moved. A crash before the first rename must not cause a needless reinstall.

**Coming back to a cleared thread.** The record stays until packages are known to be back: setup finished successfully, or the package manager's marker exists again.

- Compare folders by real path and containment. `restoreForTurn` on the goal and restart path needs an exact match today, so a thread working in a subfolder skips it.
- Before a turn, a goal, an early start or a manual check, start the setup script if its hash is unchanged and this checkout ran it before. The sweeper already makes that second check. The agent starts while setup runs and is told so, as in a new worktree. Checks wait for setup to finish.
- Otherwise tell the agent on every turn until packages are back. Today's reminder disappears after the first reply, even if that reply installed nothing.
- A manual check on a worktree without packages says so and offers setup. It does not report the project's checks as failed.
- If the whole worktree is stored later, copy the missing-packages state into the stored record. Otherwise the restored thread gets no warning, because storage only looks at packages present at that moment.
- If storage is interrupted on Windows after packages go and before Git runs, `restore` finds the original folder, forgets the record and reports nothing. Fix it to report the missing packages. This gap exists today.
- Do not add a thread activity at clearing time, because that would bump the thread and make it look active.

### Clearing caches

Each catalog entry names its platforms, how to find it, how to recognise it and how to clear it.

| Item                                                          | How it clears                            | Guard                                                                                           |
| ------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| npm                                                           | Rename and delete `_cacache`             | The folder has npm's index and content layout                                                   |
| pnpm store, Windows and Linux                                 | `pnpm store prune`                       | pnpm reports the same store path that was measured                                              |
| pnpm store, macOS                                             | Not offered                              | Prune removes files with one link, and clones always have one link, so it would empty the store |
| pnpm metadata, Electron, pip, uv, node-gyp, SwiftPM, Homebrew | Rename and delete the known cache folder | Known default location or the tool's own answer                                                 |
| Gradle                                                        | `caches` only                            | Never `gradle.properties` or init scripts, which can hold credentials                           |
| Xcode device files                                            | Delete the version folders               | No Xcode program is running                                                                     |

A location taken from tool settings must still pass the shape check and rule 3. Delete only the named child folders, never the configured folder itself, and skip a child that holds anything the tool does not write at its top level. A wrong setting must not turn "clear the cache" into "delete this folder".

Skip a cache while its tool is running anywhere on the computer, and when the process list cannot be read. Match on the command line, because npm and pnpm run as `node`, and include `xcodebuild`, `simctl` and `devicectl` for Xcode. An install that starts just after the check may have to download again or be retried.

### Check first

One action per row, each with its own confirmation that says what is lost.

| Item                                   | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idle worktrees                         | Remove through the sweeper's stored-worktree path, which can bring the folder back when the thread resumes. Count only worktrees that pass its rules, merged branch included. Link to the existing cleanup dialog for the rest. This needs a new on-demand sweeper method: 7 days, no "keep recent" count, and packages allowed, whatever the automatic settings say, because the user confirms it. The count will be lower than the mockup's 51 and 45. |
| Docker                                 | Start Docker on request, list images and build cache from `docker system df`, then prune the parts the user picks. Never prune volumes.                                                                                                                                                                                                                                                                                                                  |
| Recycle Bin                            | Empty it for the drive shown                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Android emulators and system images    | Per emulator. Refuse while it runs, starts, or is claimed by a thread in `DeviceService`. Offer an image only when no emulator uses it.                                                                                                                                                                                                                                                                                                                  |
| iPhone simulators and runtimes         | `simctl`, per runtime, with the same refusal                                                                                                                                                                                                                                                                                                                                                                                                             |
| Test browsers                          | Delete the known Playwright and Puppeteer folders                                                                                                                                                                                                                                                                                                                                                                                                        |
| Build files in the user's own projects | Only in project folders Threadlines has open, only an ignored `target` that passes the same marker, personal file and in-use checks as a worktree's                                                                                                                                                                                                                                                                                                      |

The old `.badcode` folder is shown with its size and no button. The migration is skipped when `.threadlines` already has files, so `.badcode` can hold the only copy of older work and sign-ins, and nothing on disk records which case applies.

On Windows, pruning Docker usually does not shrink its disk file. Community guides compact it from an administrator prompt. Report "cleared inside Docker" and the unchanged file size. Do not count it as freed.

### Another drive

On Windows, list fixed drives. When the worktree drive has under 15% free and another writable NTFS or ReFS drive has at least twice as much free, offer to set `worktreesDirectory` to a new subfolder there. The existing validation checks only the path, so also create and remove a test folder first. Say that existing worktrees stay put and the first install on the new drive downloads packages again, because pnpm cannot hard-link across drives.

### Automatic cleanup

"Clear packages and build files" today lets the sweeper remove merged worktrees that hold them. Extend it: with the switch on, the hourly sweep also clears build files in place, under the stricter test above, from idle worktrees it cannot remove. Without this, the Windows PC fills up again. Update the setting's text to say both.

The switch does not start anything by itself. In-place clearing runs hourly only when the switch is on and at least one automatic cleanup is on, and it waits 7 days. With both cleanups off, nothing is cleared without a click, unless the user set a size limit (below). Existing installs have the switch off unless the user turned it on, so the page's Automatic cleanup row shows its state and links to it.

### Contracts and permissions

- Put the methods in their own `WsStorageRpcGroup` and layer. Adding to the core group has broken the server's typecheck before (TS377030).
- Methods: read free space, subscribe to the report and progress, start or cancel a scan, clear selected items, run one Check first action.
- One storage job service runs for the whole server, created outside the per-connection RPC layer as idle updates are. Scans and clears go through it.
- Clearing and every Check first action take a request ID. The service saves the ID before it changes anything, as `fleetUpdates.ts` does for restarts. A second request with the same ID gets the running job or its saved result.
- Work continues if the client leaves. After a server restart, an unfinished job reports what the clearing records show, and is not run again.
- Owners and paired clients may use it. A paired client can already remove worktrees and open terminals, and the Mac reaches the Windows PC as one. Linked-computer peers and agents get no access.
- Add a `storageReport` capability. For an older server, say to update Threadlines on that computer.

### Screens

Add `fleet.storage` to the app places and the guide, a Storage section to `FleetComputerView`, and `/fleet/$environmentId/storage`. Follow the design language: one primary button, quiet groups, filled destructive buttons only inside dialogs. Offline computers show the last scan with its time and no actions. The client keeps that report itself, per computer, because the saved copy on the other computer cannot be reached, and drops it when the computer is removed.

Today's computer route renders its view directly, so the Storage route must sit beside it or under a new parent. `FleetComputersList` matches only `/fleet/<id>`, so extend that pattern or the computer loses its highlight in the sidebar. Neon reviews all text before release.

## Kept worktrees and a size limit

Added after the first release. On the Mac, the page's line "390 in use, recent or kept" stood for 123.5 GB and offered nothing. The reasons, read on Dec 23 2026:

| Why it stays                 | Worktrees | Packages and build files |
| ---------------------------- | --------- | ------------------------ |
| Only the 7-day wait          | 306       | 39.9 GB                  |
| Uncommitted work             | 28        | 4.7 GB                   |
| Running, pinned or lead chat | 11        | 2.6 GB                   |

On the home PC, clean worktrees used in the last 7 days held 134 GB.

### What the page says

The one line becomes one per reason: used in the last 7 days, still in use, uncommitted work, and another reason. Each opens to its 10 biggest worktrees with their full size and when they were last used. "Still in use" and "another reason" also say why for each.

The scan therefore looks for every reason in a recent worktree too. Being recent is now the last answer, given only when nothing else is in the way. It also lists the clearable folders of a worktree that stays, so the page and the limit can count them. This runs Git in every worktree, about 12 seconds for 250 of them on the Mac. The hourly sweep keeps the cheap look, which stops at the first sign that a worktree stays.

### Clearing without the wait

"Check first" gets a row, "Packages and build files in N recent worktrees", with one part for each worktree that has at least 10 MB to give back. One used in the last 24 hours starts unticked.

It clears only the worktrees the user ticked, and in them only the folders the scan measured. The rules of an idle worktree still hold: managed by Threadlines, not locked, no thread, terminal, agent or schedule that needs it, no program standing in it, a clean Git state, marker and personal-file checks, the gate, the record and the rename. The wait is the only rule dropped, and three take its place:

- Nothing there may have changed since the scan began: the worktree folder, `HEAD`, `index`, the build files, or the work of a thread there. Another build is not what the user was shown.
- The build files must have been quiet for 10 minutes, so a build that still runs is caught.
- No program's command line may name the worktree. A server started from another folder does not stand in it. Command lines are read whole and in any language, because a cut or garbled path matches nothing. A path in a file URL, in JSON or as Git Bash writes it counts too. A relative path does not: it needs the program's own folder, which Windows doesn't tell. When command lines can't be read, nothing is cleared.

Right before the move, those times must be the same as at the check, for every clear. A program that starts in the few seconds between is not looked for again. It would find its packages gone, and nothing that can't be installed again is lost.

Changes someone made by hand inside installed packages are not looked for. A check found none in 70 worktrees and three false alarms, and took 2.5 seconds for each worktree. Any reinstall drops such changes too, and the question says they are lost.

### Limit

A new setting, `worktreeBuildFilesLimitGb`: 0 for no limit (the default), or 10, 25, 50, 100 or 200 GB. It shows under the "Clear packages and build files" switch, on the Storage page and in Worktrees settings, and needs that switch on. It works on its own, also when both automatic cleanups are off, because choosing a size is asking for it.

The hourly sweep applies it after its 7-day clearing (`storage/BuildFilesLimit.ts`):

1. Count the clearable folders of all worktrees, kept ones included, the way the page does. A size is reused for up to a day while nobody used the worktree since, so most hours look at only a few.
2. Over the limit, read every size older than 6 hours again.
3. Leave out what the user or a tool deleted since, and clear one worktree at a time, longest unused first, until the total is under the limit. The checks are those of any clear, with a wait of one day in place of seven, and the 10 quiet minutes and command lines from above.
4. Read the setting and the battery again before each one.

It never touches a worktree used in the last 24 hours. It clears the same worktree at most once a week, or a thread used every other day would install its packages each time. It notes this before the clear, so a restart partway doesn't lose it. One that could not be cleared rests for a day, so it doesn't hold up the others. It waits while the computer is on battery or asleep. Where sizes are not exact (a Mac without the native helper, with files shared between worktrees), it does nothing, because it would clear more than it has to. The page says so.

If what is left is too new, in use or uncommitted, the total stays over the limit. The page shows the total beside it.

When a sweep cleared something after the last scan, the next visit to the page scans again, so its numbers match.

### Older versions

New fields are optional: a line's worktrees, a part's time of last use, a part that starts unticked, and the report's total for the limit. An older app shows the new lines and the row without them, so there everything in the row starts ticked. Its question still names every worktree, and the server's checks are the same. An app hides the limit for a server without the `worktreeBuildFilesLimit` capability.

### Tests

- Clearing without the wait still refuses uncommitted work, a thread that needs the worktree, a program that names it, and a worktree nobody ticked.
- A build in the last 10 minutes, use since the scan, or a write between the check and the move stops the clear.
- A folder that appeared after the scan stays.
- The limit clears the longest unused first and stops once under it. It leaves one used today, clears none twice in a week, and does nothing with sizes that are not exact, on battery, or while the switch or the limit is off.
- Turning the limit off during a sweep stops it before the next worktree.

## Low disk warning

A computer that runs out of space fails builds, and Threadlines can no longer save. Nothing said so before it happened, because a drive's free space only shows to someone who opens Fleet.

### When

| A drive is             | Below, whichever is less  | On 256 GB | On 512 GB and up |
| ---------------------- | ------------------------- | --------- | ---------------- |
| `low` on space         | 5% of the drive, or 25 GB | 12.8 GB   | 25 GB            |
| `full`, almost no room | 1% of the drive, or 5 GB  | 2.6 GB    | 5 GB             |

Only drives Threadlines and its agents write to count: the system drive, and those with the home folder, Threadlines' data, a project, or the worktrees, including those of threads that are still on an older worktree drive. A full drive of films is nobody's problem.

Which drive a folder is on comes from its path, with links followed. Each folder is asked about once, for at most a second, because a network drive that is gone never answers. After two such folders no more are asked about, since each keeps one of Node's few file threads busy, and the rest count for the drive their path names. Bind mounts on Linux are not seen through.

macOS counts space it can free by itself, such as old snapshots, as used. When the start-up drive looks low, or has warned, the server also asks macOS how much it would make available, and goes by the larger number. It takes a tenth of a second.

### How often

Each drive warns once for each level. It can warn again once the free space was above one and a half times the limit, so a drive that hovers around the limit stays quiet. What the user saw about `full` covers `low` too. The server keeps this in `state/storage/low-space.json`, so a restart repeats nothing. A full drive may refuse to save that file, so every later reading tries again.

The server looks every 5 minutes, and whenever something else reads the free space: a list on screen, a scan, the end of a clear. A look reads one number for each drive. On Windows it reuses the list of drives for an hour, so it doesn't start PowerShell each time. A drive added in between is seen within the hour, or when someone looks at Fleet.

### What the user sees

- **In every open window** connected to that computer, one notice that stays: "Home PC is low on space", "18 GB free on C:.", with **Review**, which opens its Storage page. It names every drive of that computer that is low. A window nobody is looking at also gives a system notification, once for each warning, where the system already allows those.
- **On the phone**, one alert with the same words that opens the same page. It follows the phone's "Needs you" switch and "Quiet while I'm at a computer", so it needs no new switch and no change to the relay.
- **On Fleet and the Storage page**, the free space is amber while the drive is low. That stays after the notice is closed.

Closing the notice, or opening the Storage page, on any device closes it on all of them, and a phone that was not told yet is not told anymore. A swipe and Escape close it too. The notice also goes away when there is room again, and while its computer is not connected.

A Storage page that was already open can show an older reading. It counts as seen only when it shows the drive as low itself. Until then the notice appears there too.

There is no setting to turn it off. A drive warns at most twice until there is room again.

### Server

- `storage/lowSpace.ts`: the limits and what each reading changes. Pure.
- `storage/LowSpaceWatch.ts`: `take(drives)` for every reading of the free space, `changes`, `markSeen(ids)` and `start(tellPhones)` for the loop. Startup passes it `PushAlerts.sendLowSpace`, because phone alerts are built on top of the storage layer.
- `PushAlerts.sendLowSpace` seals the alert for each phone not told yet, and returns the phones that need not be asked again. One that is quiet or could not be reached is tried again on the next look.
- `storage.subscribeLowSpace` streams the open warnings, and `storage.markLowSpaceSeen` takes their ids. `StorageDrive` gets an optional `low`. Apps go by the `lowSpaceWarnings` capability.
- `shared/storageText.ts`: the words, for the notice and the phone alert.

### Limits

- Phone alerts have the limits of those about chats. The push service keeps one for an hour, so a phone that is off for longer misses it. The notice still shows there when Threadlines is opened. If the relay's answer is lost, the next try can show the alert again. It makes no second sound within three hours.
- An older app shows no notice. A phone with an older app still gets the alert.
- A computer that is off or asleep doesn't warn.

### Tests

- A drive warns once at each level, stays quiet while it hovers, and warns again after there was room.
- A restart repeats nothing.
- A drive that holds nothing of Threadlines never warns, and folders on drives that never answer hold up nothing.
- A warning someone closed while the drive was too full to save it stays closed after a restart.
- On a Mac, space that macOS can free itself prevents the warning, and counts as room again.
- A phone alert waits while someone is at a computer, is tried again after a failure, reaches each phone once, and is not sent after someone saw the warning.
- The notice stays while the free space changes. Closing it, or opening a Storage page that shows the drive as low, marks it as seen.

## Order of work

1. Fix the leftover worktree folders on Windows (below), because clearing depends on the same delete behaviour.
2. Scanner, native Mac helper, catalog and saved report.
3. The worktree gate, then in-place clearing, its records, the return path and the automatic sweep.
4. Cache clearing and Check first actions.
5. The job service, contracts, Fleet screens, guide and copy.
6. Tests on real Windows and macOS machines, then review of the diff.

### Leftover worktree folders on Windows

The Windows PC had 53 worktree folders that Git no longer lists. They hold folders and junctions, and no files. Each belongs to an archived thread.

**Cause.** pnpm fills `node_modules` with junctions, and Git for Windows mishandles them in `git worktree remove`. From 2.54 it skips them, leaves the folders around them and exits 0. Before 2.54 its source shows it going into them and deleting what they point to. `removeWorktreeUnlocked` took exit 0 as finished, and the cleanup dialog did not delete ignored folders before calling Git, as the sweeper does.

**Fix.** PR #1613. A forced removal on Windows deletes ignored and untracked files itself before calling Git, and every removal checks the folder afterwards. It also stops `removeIgnoredPaths` at the first link on a path, because Git for Windows lists files through a junction. In-place clearing must keep that rule. The new tests passed in Windows CI on Git 2.56.1 with real junctions.

**Existing leftovers.** They join "Safe to clear" only when Git does not list them, the exact path is recorded as the worktree of an archived thread and of no active one, it sits in the default Threadlines worktree folder, and a walk that does not follow links finds only links and folders. One regular file, or one unreadable folder, excludes the whole leftover. Leftovers in a custom worktree folder are shown without a button.

## Tests

- Deletion safety: links and junctions pointing outside, a folder or one of its parents swapped for a link between check and rename, another volume mounted inside, locked files, unreadable folders, and a cache setting pointing at the home folder.
- Personal files: `.env`, keys, `gradle.properties` and ordinary notes inside every folder type, and unfinished pnpm patches.
- Races: pause between the final check and the rename, then start typing, start a turn, ask for a side answer, open a terminal, run a check and remove the worktree by hand. Repeat for whole-worktree storage, and confirm nothing deadlocks.
- Outside programs, on all three systems: a build started from a terminal outside Threadlines, and a shell or watcher standing in the worktree root. On Windows, also crash during the rename probe.
- Requests: two clients sending the same request at once, and a connection lost before the reply.
- Crashes: stop the server after the record, between two renames, during deletion, and on Windows between package removal and Git. Include a clear that only touched `target`, and a monorepo where the second package folder is locked.
- Return: with and without a setup script, with a changed script, with a script this checkout never ran, after a failed setup, after a reply that installed nothing, and through a manual check.
- Clear in place, then store and restore the whole worktree.
- Settings: the switch on with both automatic cleanups off clears nothing.
- Worktrees and leftovers on the old drive still show after the worktree folder moves.
- Age: a cleared worktree keeps its idle age.
- Sizes: hard links inside and outside an item, APFS clones counted once, the bar adding up to used space, and OneDrive files that are online only.
- Leftovers on real Windows: a dialog deletion with pnpm packages leaves nothing, and a package linked from another project survives.
- Old servers, phone width, light and dark, a reload while the other computer is offline, and reconnects during a scan and during clearing.
- Server responsiveness while a full scan runs.
- All destructive tests use temporary folders, never the live data folder.

## Left out

- **Compacting Threadlines' database.** It frees 1.4 GB on the Mac, needs the server stopped and needs room for up to two extra copies. The page shows its size but offers no button. The mockup had one.
- **Clearing Jujutsu workspaces.** They are shown with their size only. Clearing them needs its own ignored-file and restore code.
- **A shared Rust build folder.** It would cut the regrowth, but Cargo locks the build folder, so builds in different worktrees would wait for each other. That is a choice for each project.
- **Trimming agent history.** Antigravity uses 22 GB on the Mac, nearly all for sessions Threadlines still has on record.

## Decisions

1. Should the existing "Clear packages and build files" switch also cover in-place clearing? Recommended: yes. A second switch would be hard to tell apart.
2. Is it fine to leave out database compaction? Recommended: yes, for 1.4 GB.
3. Should the Windows deletion fix ship first, as its own change? Recommended: yes. It affects the cleanup dialog today.

All three were agreed on Dec 22 2026.

# Store tool pictures as files

Status: built on Dec 22 2026. See "What was checked".

## Goal

Stop keeping agents' pictures inside the database. Give back the space they take today. Lose no picture, and change nothing the user sees except faster chats.

## Why

The database stores every picture an agent opened, captured or generated, as base64 text inside the tool step. Measured on one Mac on Dec 22 2026:

|                                                       | Amount  |
| ----------------------------------------------------- | ------- |
| Database                                              | 15.1 GB |
| Pictures in `projection_thread_activities` (13,900)   | 3.9 GB  |
| Second copies in `orchestration_events`               | 1.1 GB  |
| Free pages the file never gave back                   | 1.3 GB  |
| Growth in the main table, December 1 to 22            | 2.1 GB  |
| Pictures sent when one chat opens, worst case         | 55 MB   |
| Chats that send more than 5 MB of pictures on opening | 78      |

The finished job, run on a copy of that database:

|                                      | Result                                     |
| ------------------------------------ | ------------------------------------------ |
| Moving the pictures                  | 153 seconds, each file flushed and checked |
| Longest the server was held          | 46 ms, and 2 ms or less 99% of the time    |
| Picture files written                | 13,072 files, 2.86 GB                      |
| Compaction, with its checks          | 46 seconds                                 |
| Database after compaction            | 7.9 GB, down from 15.1 GB                  |
| Total on disk, database and pictures | 10.7 GB, down from 15.1 GB                 |
| Pictures whose bytes changed         | None, checked by hash after each part      |

The middle rows matter. Until the database is compacted, moving old pictures out makes disk use go up by 2.9 GB, because SQLite keeps the freed pages. So moving old pictures and compacting belong to one action.

## Rules that must hold

1. No picture is lost. A row changes only after its file is on disk, flushed, and read back with the same hash. If any step fails, the row keeps its bytes.
2. The stored bytes are the bytes the agent saw. No re-encoding.
3. An older app connected to a newer server still gets base64, exactly as today. A newer app still reads base64 from an older server.
4. A picture file is deleted only when no tool step of a live thread names it, and only after the change that removed the last name is safely on disk.
5. Commands keep their order. A slow picture write must not let a later command overtake it.
6. Reading, decoding, writing and hashing old pictures runs in a process of its own. The server does one short transaction for each row. In it, it hashes the row once more, because checking the row and changing it must be one step.

## Design

### Where a picture lives

`<stateDir>/attachments/pictures/<thread segment>/<uuid>.<ext>`

- The uuid is the first 128 bits of the SHA-256 of the bytes, written as a uuid. The same picture in one thread is one file, so a step's updated and completed rows, and the event copies, share it.
- The picture's id is `pic-<thread segment>-<uuid>`, at most 121 characters. It fits the existing `ChatAttachmentId` pattern, so the `/attachments/<id>` route and the `attachments.read` RPC serve it with their current sign-in checks and sandbox headers.
- The `pic-` prefix tells the two kinds apart. `resolveAttachmentPathById` tries more than 20 extensions with blocking calls and then lists the whole attachments folder. A picture id skips all of that and looks only in its own folder, without blocking.
- One copy per thread, not one per computer. Sharing across threads would save only 28 MB of 2.8 GB here and would need reference counting.
- A subfolder, because the attachment cleanup on revert deletes any file in `attachments/` that no message names. That cleanup skips subfolders, in this build and in older ones.

### What the row holds

All 13,945 stored pictures use one of two shapes. Both get a small reference in place of the bytes:

- `data.result.content[].source` and `data.item.result.content[].source`: `{ type: "stored", id, media_type, size, width, height }`.
- `data.item.result` as a string (Codex generated images): the string is removed and `data.item.storedResult` holds the same reference.

An older build that meets a reference shows the file name, or loads the named path when there is one. It does not fail.

Only steps whose kind starts with `tool.` and whose pictures `readToolImages` would show inline are changed. Those are the steps that get a row in `projection_thread_media`, and that row is what keeps the file. Any other shape stays as it is. The format comes from the bytes (`detectRasterImageMimeType`). SVG and unknown formats stay in the row. So do pictures under 12 KB: there are 410 of them here, 2.7 MB in all.

Width and height are read from the file header. The chat uses them to reserve the space before the picture loads, so rows don't jump.

### Writing new pictures

`OrchestrationEngine.dispatch` is the one point every new tool step passes, imports included. Secrets are already hidden by then.

`dispatch` starts the picture write and queues the command in the same moment, so the order of commands doesn't change. The worker waits for the write before it opens the transaction. By then it is usually done: a flush takes 4 ms here. If it takes longer than 2 seconds, or fails, the command goes through with the bytes in it, as today, and one warning is logged.

One write:

1. Decode and hash. Mark the picture as in use (see "Deleting files").
2. If the file exists, read it and compare the full hash. Same hash: reuse it. Different hash: keep the bytes in the row.
3. Otherwise write to a temporary name in the same folder, flush, rename, and make the rename durable. On macOS and Linux that means flushing the folder, and its parent when the folder is new. On Windows it means opening the renamed file and flushing it again. Renames on Windows are retried, because a virus scanner can hold the file.
4. Read the file back and compare the hash.
5. The worker swaps the bytes for the reference and commits.

`fileOriginals.ts` already has most of step 3 (`writeDurably`), but it ignores a failed folder flush. Here a failed flush means the bytes stay in the row.

On a full disk both the file and the database write can fail. That is no worse than today, when the same bytes go to the same disk.

`threadMediaForActivity` gains a `stored` kind that keeps the path, call and index an `inline` row has. The Media tab needs those to avoid listing a project picture twice. It still tells clients `inline`, so it needs no client change. `readChatMedia` reads the media row and the step in one query, so a conversion between two queries can't make a picture look missing.

### Sending pictures to the app

`subscribeThread` and `getTurnActivities` take a new optional `acceptsStoredPictures`. Without it the server puts the base64 back before sending, in both shapes. That covers the snapshot, the replay after a reconnect, live events, and older turns. `replayEvents` always puts it back, since no current client calls it.

- The base64 goes back before `shareRepeatedPayloadValues` runs. Older apps already use that sharing, and would otherwise download each picture twice.
- Files are read without blocking, at most 8 at a time.
- When a file is missing, the block is sent without bytes and the app shows the name.

In the app, a picture keeps the id it has today, which names its place in the tool call. The file's reference goes in a new `stored` field. If the file's id took its place, the finished version of a picture would show up beside the unfinished one instead of replacing it.

The tile loads `/attachments/<id>` on this computer's own connection. For a linked computer or a phone it uses `attachments.read`, the same split message attachments use now. Rows only load as the reader reaches them. The full-screen viewer loads the step's other pictures as the reader steps to them, through the `load` it already supports. A tile whose picture can't load shows the file name, not a broken image.

### Deleting files

A `PictureFileSweep` runs two minutes after start, every 30 minutes, and shortly after a thread is deleted or reverted. It is modelled on `PageFileSweep`, but it can't be a copy of it. Page files get a new random name each time. A picture file can come back into use when the agent sees the same picture again.

- **In use.** Every write marks its picture before it touches the file, and the mark stays until the next sweep starts after the command has committed. The sweep checks the mark and deletes the file in one uninterrupted step, so a picture can't come back into use between the two.
- **Safely on disk.** SQLite can lose its last commits in a power cut. If a revert were lost that way, the step would come back without its file. So the sweep deletes only after a completed checkpoint that follows its read of the rows (`checkpointNow`). Otherwise it waits for the next run.
- **Known threads only.** The sweep touches only folders of threads this database has a row for, deleted ones included. When the desktop app finds a damaged database it puts it aside and starts an empty one. Without this rule the sweep would then delete every picture the old database still needs.
- **Asks the steps too.** Before it deletes a file of a live thread, it reads that thread's steps, so a wrong media row can't cost a picture.
- Files younger than an hour stay, as with pages.

Event copies don't keep a file alive. After a revert an event can name a file that is gone. The only reader is the replay after a reconnect, and the revert follows in the same replay.

The storage estimate shown before deleting threads counts the thread's picture folder with the page files, as space that comes free later.

### Storage maintenance

`StorageMaintenance` reads a step, shortens it, and writes it back by id alone. If the step changed in between, the old version wins. Its update must also require that the step is still what it read. It must keep stored references whole, and compare them when it checks that no picture changed.

### Moving a thread to another computer

A move already trims any step over 16,000 characters, so pictures over 12 KB don't travel today. A reference is short and would slip through, pointing at a file the other computer doesn't have. The export trims steps with a stored picture the same way it trims large ones. The import drops every stored reference, in `PictureStore.prepare`. The same place drops a reference to another thread's folder from any new step, because only this server writes them.

### Shrinking an existing database

A row on Fleet's Storage page, for each computer: pictures stored inside chat history, with an estimated size. It goes under "Check first", with its own button and dialog. "Safe to clear" would be wrong: everything there starts ticked and runs from one button, so clearing build caches would also rewrite chat history.

The dialog says what happens, how long the next start will take, and how much free space it needs. The row shows when the action would free at least 500 MB, and stays until a started job is finished. For a new database, which gives free pages back by itself, those pages don't count. The estimate uses the free pages and the picture sizes in `projection_thread_media`, less the files to be written. It leaves out the event copies, so it errs low. The row waits until the Media index has finished looking through older chats (`threadMediaBackfillPending`).

The job keeps its own state in the state folder: moving, waiting for restart, compacting, done, stopped, interrupted, or failed with a reason. The Storage page's existing jobs can't carry this. They report every restart as a failure and have no way to stop. The page says "freed" only after compaction has finished and the size was measured, because after part 1 the disk is fuller than before.

Two kinds of database exist. One made or compacted since Dec 8 2026 is in incremental mode and can give free pages back while it is open. An older one can't. Both go through part 1. Only an older one needs part 2.

**Part 1, while Threadlines runs.** Move old pictures to files.

- Check free space first, on the database's drive and on the drive SQLite uses for temporary files. The need is the picture files, 1 GB to spare, and for an older database what `compactDatabase` asks for. Here that is about 20 GB free for a 15 GB database. If there isn't enough, the row says how much is missing and nothing starts.
- Check again when a restart resumes the job, and after every 200 rows. The job stops when less than half of the spare gigabyte is left.
- A child process (`picture-move-worker`) with its own read-only connection reads, decodes, hashes, writes and verifies. It takes one step at a time and holds no long read. The server only makes the swap: one short transaction that updates the step and its media row. It checks the step's id, its thread and its content first. A revert frees row numbers, and SQLite gives them to new rows.
- Tool steps: walk `projection_thread_activities` itself in windows of 500 row ids. A window reads only ids and sizes. The walk doesn't rely on the media index to find pictures.
- Events: walk `orchestration_events` the same way, after the steps. An event is changed only if a step in the same thread names the same file. Events of reverted turns keep their bytes until they are pruned.
- No position is saved. A restart walks again from the start, and a step whose pictures already moved is skipped at once.
- A Stop button ends the job between two steps. Rows already moved stay moved. Every press has its own id, so a press that is sent again after a lost connection can't undo what someone pressed since.
- A database in incremental mode then gives the free pages back, about 64 MB at a time, and the job is done. No restart is needed. A test database of 2.2 GB took 24 seconds from start to end, and the server never took longer than 18 ms to answer.

**Part 2, at the next start, for an older database.** Compact the file. It needs the database to itself, so it can't run live.

- It runs by itself only when the desktop app started the server, because only the desktop app can wait. A server started over SSH is stopped after 60 seconds without an answer, unless its log shows a database upgrade, and other service managers have limits too. On those computers the row gives the command to run with the server stopped: `npx -y @threadlines/server@<version> compact-db`, with `--base-dir` when the data isn't in the usual folder. `npx`, because a server started over SSH leaves no `threadlines` command behind. The command marks the job as done too.
- In our Docker image the container ends with its server, so no command can run in it. The row shows one line that stops the container, runs `compact-db` in a second container on the same volumes and starts the first one again. It names the container by the id in `/proc/self/mountinfo` and reuses that container's image. The image sets `THREADLINES_DOCKER_IMAGE` for this. `docker/README.md` has the same steps by hand.
- "The desktop app started it" means the server got the desktop app's one-time token. The mode alone can be set by hand.
- The start marks the job as compacting, then runs the existing `compactDatabase` with `--skip-prune` behavior before anything opens the database. If the next start finds that mark, the last try was cut short. It records "interrupted", starts normally, and the row offers to try again. So a crash can't cause a loop. A `VACUUM` that is cut short leaves the old file intact.
- `compactDatabase` waits up to 5 seconds for the lock, where today it gives up at once.
- The page says about 1 minute for every 5 GB, and for every 2 GB on Windows, where a 3.6 GB database took 2 minutes. The copy of the 15 GB database took 46 seconds with its files already in memory, and a cold start takes longer. A test database that stayed at 14 GB took 76 seconds.
- The server writes a start line and a finish line, like the migration lines. The desktop app must learn both. Without them it gives up after 5 minutes in all. With them it keeps waiting and the startup window says what is happening. Quitting in the middle is safe.
- If there is no longer enough space, or a check fails, the server starts normally and the row shows why.
- Afterwards the database is in incremental mode and gives space back by itself.

Nobody's old pictures move without pressing this. New pictures go to files for everyone from the first start.

## Order of work

1. The picture store, the reference format in `packages/shared`, and reading: `resolveAttachmentPathById`, `readToolImages`, the Media tab, sending base64 to older apps.
2. The app: load by id, reserve the space, the full-screen viewer, linked computers and phones.
3. Writing new pictures, the sweep, storage maintenance, the storage estimate, thread moves.
4. Part 1 and part 2 of the shrink job, the startup window text, and the Storage page row.
5. Copy pass on all new text by Neon, and before and after shots of the Storage page.

This ships as one build. The steps are an order, not separate releases.

## Tests

- A tool step with a picture: the row and the event hold a reference, and the chat, the Media tab and the attachment route return the same bytes.
- The disk write fails, a flush fails, or the existing file is damaged: the picture stays in the row and still shows.
- A slow picture write followed at once by another command: the other command still comes second.
- An app that doesn't ask for references gets base64, in both shapes, from the snapshot, the replay, live events and older turns.
- The sweep keeps pictures of live and archived threads, removes those of deleted threads and reverted turns, and leaves folders of unknown threads alone.
- The sweep is paused just before a delete, the same picture is written again by a new step and by the shrink job, and the file survives.
- Storage maintenance and the shrink job work on the same step at once: neither undoes the other.
- The shrink job: bytes match before and after, a restart in the middle continues, a row that changed meanwhile or got another step's number is skipped, a failed write leaves the row as it was, Stop works and stays, an event of a reverted turn keeps its bytes, a full disk is noticed after a restart, and a database in incremental mode finishes by itself.
- Compaction at start: it works, it is skipped without enough space on either drive, it doesn't run on a server the desktop app didn't start, and killing it midway starts normally next time and shows "interrupted".
- A moved thread arrives with no reference to a missing file.
- In the browser: a tile loads over HTTP on this computer and over RPC for a linked one, the row keeps its height while loading, a missing file shows its name, a finished picture replaces the unfinished one, and the viewer steps through all pictures of a step.

## What was checked

- Done: the whole job on a copy of a real database, with the hash of every picture compared before, between and after the two parts.
- Done: the desktop app on macOS, with a 15 GB test database. The startup window showed for the whole compaction and the app opened by itself. Quit in that window stopped the compaction within a second, and the next start offered to try again.
- Done: both kinds of database in the running app, from the button to "Freed". The older kind with the command. All 1,882 picture files matched their hash afterwards.
- Done: the desktop app on a Windows 11 PC. Part 1 took 49 seconds for 1,464 pictures. The server answered within 108 ms at worst, while the regular storage maintenance also ran. Hard kills at five moments of part 1 and four of the compaction lost nothing, and Try again finished each job.
- Done: simulated power cuts. The job ran on a virtual disk while images of that disk were taken, 27 on Windows (NTFS) and 22 on Linux (ext4). An image holds only what the system had written to the disk by then. No image missed a picture or had a damaged database. Every image that was given the job again finished it. Unflushed control files were lost from many images, and flushed ones from none.
- Done: the Docker image, with a 1 GB database. The row's command worked, also in a container with its own hostname, and all 976 pictures matched their hash. The steps in `docker/README.md` worked after `docker kill`, with Compose, and after an earlier try was killed in the middle. A second container is refused while the first one's server has the database open.
- Not done: a packaged build on Windows. The tests ran the development build of the app.
- Known limit: when `compact-db` runs in a terminal and someone opens the desktop app, nothing shows for about 23 seconds, then "couldn't start, database is locked". The command still finishes.
- Known limit: if the desktop app is force-quit while the database is being compacted, the server process goes on until it finishes. A launch in those minutes shows "couldn't start, database is locked" with a Try Again button. In a test that lasted under a minute, and no picture was lost.

## Left out

- **Smaller picture files.** Lossless WebP would shrink the PNGs by 38%, about 0.8 GB here. It needs an image encoder the server doesn't have, about 130 ms of CPU per picture, and it would change the stored bytes. Recompressing PNG with Node's own zlib saves only 3%.
- **Deleting old pictures by age.** Archived threads can be reopened. A separate "clear old screenshots" choice can come later, and this design makes it simple.
- **Pictures in moved threads.** They don't travel today. Carrying them is its own feature.
- **Attachments, page files and recordings.** Already files.

## Decisions

All three were agreed on Dec 22 2026.

1. Bring back database compaction, which the Storage page plan left out because it freed 1.4 GB. With this change it frees 4.5 GB.
2. Move old pictures only when the user presses the button. Doing it silently would raise disk use until the database is compacted.
3. Leave out WebP, for 0.8 GB.

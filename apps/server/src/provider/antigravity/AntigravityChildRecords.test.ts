// @effect-diagnostics nodeBuiltinImport:off
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { canMakeSymlinks } from "../../testUtils/symlinks.ts";
import {
  type AntigravityChildrenReading,
  antigravityChildLaunches,
  antigravityChildOf,
  antigravityChildrenOf,
  antigravityChildTranscript,
  antigravitySwarmEntryId,
  readAntigravityChildren,
} from "./AntigravityChildRecords.ts";
import {
  openAntigravityProfileFile,
  removeAntigravityConversationTree,
} from "./AntigravitySessionLog.ts";
import { ANTIGRAVITY_TOOL_TEXT_LIMIT } from "./AntigravityToolCalls.ts";

const PARENT = "7d40e54d-5977-4239-940b-246cdd81a12b";
const symlinkDir = (target: string, dest: string) =>
  symlink(target, dest, process.platform === "win32" ? "junction" : "dir");
const removeDirLink = (dest: string) => (process.platform === "win32" ? rmdir(dest) : rm(dest));

/** A profile with the CLI's records as agy 1.5.12+ writes them (shapes from T3 Code's fixtures). */
async function makeProfile() {
  const profile = await mkdtemp(path.join(os.tmpdir(), "agy-child-records-"));
  const brain = path.join(profile, "antigravity-acp", "brain");
  const write = async (segments: ReadonlyArray<string>, value: unknown) => {
    const file = path.join(brain, ...segments);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  const child = async (id: string, callId: string, state = "SUBAGENT_STATE_ALIVE") => {
    await write([PARENT, ".system_generated", "subagents", `${id}.json`], {
      conversationId: id,
      subagentDescriptor: { typeName: "research", role: "Line Counter" },
      state,
    });
    await write([id, ".system_generated", "messages", "launch.json"], {
      sender: PARENT,
      content: "Count lines in README.md",
      sourceMetadata: {
        tool: { conversationId: PARENT, toolCall: { id: callId, name: "invoke_subagent" } },
      },
    });
    await write([id, ".system_generated", "messages", "read.json"], { launch: true });
  };
  const report = (child: string, content: string) =>
    write([PARENT, ".system_generated", "messages", `${child}-report.json`], {
      sender: child,
      content,
    });
  return { profile, brain, write, child, report };
}

const withProfile = <A>(
  use: (records: Awaited<ReturnType<typeof makeProfile>>) => Effect.Effect<A>,
) =>
  Effect.acquireUseRelease(Effect.promise(makeProfile), use, (records) =>
    Effect.promise(() => rm(records.profile, { recursive: true, force: true })),
  );

/** Each bucket as `conversationId:launchCallId`, for comparing a whole reading at once. */
const summary = (reading: AntigravityChildrenReading) =>
  reading.available
    ? Object.fromEntries(
        (["running", "reported", "killed"] as const).map((state) => [
          state,
          reading[state].map((child) => `${child.conversationId}:${child.launchCallId ?? "?"}`),
        ]),
      )
    : reading;

describe("readAntigravityChildren", () => {
  it.live("sorts a session's children into running, reported and killed, by their launch", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await records.child("child-working", "call_working");
          await records.child("child-reported", "call_reported");
          await records.child("child-killed", "call_killed", "SUBAGENT_STATE_KILLED");
          await records.report("child-reported", "README.md has 42 lines.");
          // A follow-up message is not a launch.
          await records.write(["child-working", ".system_generated", "messages", "followup.json"], {
            sender: PARENT,
            content: "Also check LICENSE",
            sourceMetadata: { tool: { toolCall: { id: "call_followup", name: "send_message" } } },
          });
        });
        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        expect(summary(reading)).toEqual({
          running: ["child-working:call_working"],
          reported: ["child-reported:call_reported"],
          killed: ["child-killed:call_killed"],
        });
        expect(antigravityChildOf(reading, "call_reported")?.report).toBe(
          "README.md has 42 lines.",
        );
        // Without argumentsJson the role is the entry's and the prompt the launch message's.
        expect(antigravityChildOf(reading, "call_working")?.launch).toEqual({
          role: "Line Counter",
          prompt: "Count lines in README.md",
        });
        expect(antigravityChildOf(reading, "call_followup")).toBeUndefined();
      }),
    ),
  );

  it.live("keeps the opening of long inbox and swarm reports when truncating", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        const longInboxReport = `## Repo Browsing Summary\n\n${"a".repeat(ANTIGRAVITY_TOOL_TEXT_LIMIT + 500)}\n\nTail note`;
        const longSwarmReport = `@coordinator [done] GitLab PR findings\n\n${"b".repeat(ANTIGRAVITY_TOOL_TEXT_LIMIT + 500)}\n\nTail note`;
        const workerId = "66666666-6666-4000-8000-666666666666";
        yield* Effect.promise(async () => {
          await records.child("child-long", "call_long");
          await records.report("child-long", longInboxReport);
          await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
            members: {
              coordinator: { conversation_id: PARENT, role: "coordinator", wake_mode: "mentions" },
              researcher: {
                conversation_id: workerId,
                role: "worker",
                wake_mode: "mentions",
              },
            },
          });
          await records.write(
            [PARENT, ".system_generated", "swarm", "board.jsonl"],
            `${JSON.stringify({ seq: 1, agent: "researcher", text: longSwarmReport })}\n`,
          );
          await records.write([workerId, ".system_generated", "messages", "launch.json"], {
            sender: PARENT,
            content: "Research GitLab PRs",
            sourceMetadata: {
              tool: {
                conversationId: PARENT,
                toolCall: {
                  id: "call_swarm_long",
                  name: "swarm",
                  argumentsJson: JSON.stringify({
                    action: "add",
                    name: "researcher",
                    brief: "Research GitLab PRs",
                  }),
                },
              },
            },
          });
        });

        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        const inboxReport = antigravityChildOf(reading, "call_long")?.report;
        expect(inboxReport).toBeDefined();
        expect(inboxReport!.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
        expect(inboxReport!.startsWith("## Repo Browsing Summary\n\n")).toBe(true);
        expect(inboxReport!.endsWith("\n\n[Output truncated]")).toBe(true);
        expect(inboxReport!.startsWith("[Earlier output truncated]")).toBe(false);

        const swarmReport = antigravityChildOf(reading, "call_swarm_long")?.report;
        expect(swarmReport).toBeDefined();
        expect(swarmReport!.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
        expect(swarmReport!.startsWith("@coordinator [done] GitLab PR findings\n\n")).toBe(true);
        expect(swarmReport!.endsWith("\n\n[Output truncated]")).toBe(true);
        expect(swarmReport!.startsWith("[Earlier output truncated]")).toBe(false);
      }),
    ),
  );

  it.live("ties no child to a launch two children claim", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          // Create child-b first so directory order does not rely on creation order.
          await records.child("child-b", "call_twin");
          await records.child("child-a", "call_twin");
        });
        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        expect(summary(reading)).toEqual({
          running: ["child-a:?", "child-b:?"],
          reported: [],
          killed: [],
        });
        expect(antigravityChildOf(reading, "call_twin")).toBeUndefined();
      }),
    ),
  );

  it.live("says when there are no records, and when they can't be trusted", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        expect(yield* readAntigravityChildren(records.profile, PARENT)).toEqual({
          available: false,
          reason: "no-records",
        });
        // A session id that walks a path is refused outright.
        expect(yield* readAntigravityChildren(records.profile, "../x")).toEqual({
          available: false,
          reason: "unreadable",
        });
        yield* Effect.promise(() => records.child("child-a", "call_a"));
        expect((yield* readAntigravityChildren(records.profile, PARENT)).available).toBe(true);
      }),
    ),
  );

  it.live("doesn't follow a link out of the profile", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        const elsewhere = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "agy-child-elsewhere-")),
        );
        yield* Effect.promise(async () => {
          await records.child("child-a", "call_a");
          await writeFile(path.join(elsewhere, "transcript.jsonl"), '{"step_index":1}\n');
          await mkdir(path.join(records.brain, "child-a", ".system_generated"), {
            recursive: true,
          });
          await symlinkDir(
            elsewhere,
            path.join(records.brain, "child-a", ".system_generated", "logs"),
          );
        });
        // The linked transcript is not read: only the instruction shows.
        const transcript = yield* antigravityChildTranscript(records.profile, PARENT, "call_a");
        expect(transcript?.entries.map((entry) => entry.id)).toEqual(["launch"]);
        // A linked subagents folder is no records at all.
        yield* Effect.promise(async () => {
          await rm(path.join(records.brain, PARENT, ".system_generated", "subagents"), {
            recursive: true,
          });
          await symlinkDir(
            elsewhere,
            path.join(records.brain, PARENT, ".system_generated", "subagents"),
          );
        });
        expect((yield* readAntigravityChildren(records.profile, PARENT)).available).toBe(false);
        yield* Effect.promise(() => rm(elsewhere, { recursive: true, force: true }));
      }),
    ),
  );

  it.live("skips a message it can't read instead of giving up on the session", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await records.child("child-a", "call_a");
          await records.child("child-b", "call_b");
          await records.report("child-b", "Done.");
          // A report the CLI is still writing.
          await records.write([PARENT, ".system_generated", "messages", "partial.json"], '{"sen');
        });
        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        expect(summary(reading)).toEqual({
          running: ["child-a:call_a"],
          reported: ["child-b:call_b"],
          killed: [],
        });
        expect(reading.available && reading.unreadable).toBe(1);
      }),
    ),
  );

  it.live("counts every entry of a folder toward its limit, read one at a time", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await records.child("child-a", "call_a");
          await records.child("child-b", "call_b");
          await records.child("child-c", "call_c");
          const inbox = path.join(records.brain, PARENT, ".system_generated", "messages");
          await mkdir(inbox, { recursive: true });
          for (let index = 0; index < 300; index += 1) {
            await writeFile(path.join(inbox, `${index}.tmp`), "");
          }
        });
        expect(
          yield* readAntigravityChildren(records.profile, PARENT, { maxInboxMessages: 256 }),
        ).toEqual({
          available: false,
          reason: "unreadable",
        });
        expect(yield* readAntigravityChildren(records.profile, PARENT, { maxChildren: 2 })).toEqual(
          {
            available: false,
            reason: "unreadable",
          },
        );
      }),
    ),
  );

  it.live(
    "tracks completions across long sessions with hundreds of task inbox messages and >64 children",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            // Simulate a long-running session whose parent inbox accumulates
            // >256 background command notifications before subagents finish.
            for (let index = 0; index < 320; index += 1) {
              await records.write([PARENT, ".system_generated", "messages", `task-${index}.json`], {
                sender: `${PARENT}/task-${index}`,
                content: `Task ${index} exited with code 0`,
              });
            }
            for (let index = 0; index < 70; index += 1) {
              const id = `child-${String(index).padStart(3, "0")}`;
              const callId = `call_${index}`;
              const finished = index < 69;
              await records.child(
                id,
                callId,
                finished ? "SUBAGENT_STATE_KILLED" : "SUBAGENT_STATE_ALIVE",
              );
              if (finished) {
                await records.report(id, `Report from ${id}`);
              }
            }
          });

          const first = yield* readAntigravityChildren(records.profile, PARENT);
          expect(first.available).toBe(true);
          if (!first.available) return;
          expect(first.unreadable).toBe(0);
          expect(first.reported).toHaveLength(69);
          expect(first.running.map((child) => child.conversationId)).toEqual(["child-069"]);
          expect(antigravityChildOf(first, "call_0")?.report).toBe("Report from child-000");

          // A subsequent report still settles the remaining child after prior messages were read.
          yield* Effect.promise(async () => {
            await records.report("child-069", "Final report");
          });
          const second = yield* readAntigravityChildren(records.profile, PARENT);
          expect(second.available).toBe(true);
          if (!second.available) return;
          expect(second.running).toEqual([]);
          expect(second.reported).toHaveLength(70);
          expect(antigravityChildOf(second, "call_69")?.report).toBe("Final report");
        }),
      ),
  );

  it.live(
    "invalidates cached inbox messages on equal-length rewrites, leaf symlinks, and ancestor swaps",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          const elsewhere = yield* Effect.promise(() =>
            mkdtemp(path.join(os.tmpdir(), "agy-child-cache-elsewhere-")),
          );
          const messagesDir = path.join(records.brain, PARENT, ".system_generated", "messages");
          const reportPath = path.join(messagesDir, "child-a-report.json");
          const cacheOptions = { cacheRacyWindowMs: 50 };
          const waitPastRacyWindow = () =>
            new Promise<void>((resolve) => {
              setTimeout(resolve, 75);
            });
          yield* Effect.promise(async () => {
            await records.child("child-a", "call_a");
            await records.report("child-a", "First text");
            // Wait past the racy-stat window so the first read caches the report.
            await waitPastRacyWindow();
          });
          const first = yield* readAntigravityChildren(records.profile, PARENT, cacheOptions);
          expect(antigravityChildOf(first, "call_a")?.report).toBe("First text");

          // An equal-length rewrite (same byte size) must invalidate the cached entry.
          yield* Effect.promise(async () => {
            await writeFile(
              reportPath,
              JSON.stringify({ sender: "child-a", content: "Other text" }),
            );
          });
          const second = yield* readAntigravityChildren(records.profile, PARENT, cacheOptions);
          expect(antigravityChildOf(second, "call_a")?.report).toBe("Other text");

          // Cache the updated file, then swap the inbox directory for a symlink mid-read.
          yield* Effect.promise(waitPastRacyWindow);
          expect(
            antigravityChildOf(
              yield* readAntigravityChildren(records.profile, PARENT, cacheOptions),
              "call_a",
            )?.report,
          ).toBe("Other text");
          let swapped = false;
          const ancestorSwapped = yield* readAntigravityChildren(records.profile, PARENT, {
            ...cacheOptions,
            beforeCacheLookup: async () => {
              if (swapped) return;
              swapped = true;
              await rename(messagesDir, `${messagesDir}.moved`);
              await symlinkDir(`${messagesDir}.moved`, messagesDir);
            },
          });
          expect(ancestorSwapped.available && ancestorSwapped.unreadable).toBe(1);
          expect(antigravityChildOf(ancestorSwapped, "call_a")?.state).toBe("working");

          // Restore the directory, warm the cache again, then swap the leaf file for a symlink.
          yield* Effect.promise(async () => {
            await removeDirLink(messagesDir);
            await rename(`${messagesDir}.moved`, messagesDir);
            await waitPastRacyWindow();
          });
          expect(
            antigravityChildOf(
              yield* readAntigravityChildren(records.profile, PARENT, cacheOptions),
              "call_a",
            )?.report,
          ).toBe("Other text");
          if (canMakeSymlinks) {
            yield* Effect.promise(async () => {
              const externalFile = path.join(elsewhere, "spoof.json");
              await writeFile(
                externalFile,
                JSON.stringify({ sender: "child-a", content: "Spoofed" }),
              );
              await rm(reportPath);
              await symlink(externalFile, reportPath);
            });
            const third = yield* readAntigravityChildren(records.profile, PARENT, cacheOptions);
            expect(third.available && third.unreadable).toBe(1);
            expect(antigravityChildOf(third, "call_a")?.state).toBe("working");
          }
          yield* Effect.promise(() => rm(elsewhere, { recursive: true, force: true }));
        }),
      ),
  );

  it.live(
    "defers killed settlement when a cold parent inbox read hits its byte budget, then settles reported once warm",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          const cacheOptions = { maxParentInboxReadBytes: 2_500, cacheRacyWindowMs: 50 };
          yield* Effect.promise(async () => {
            // Several task messages plus a finished child's report exceed the cold budget together.
            for (let index = 0; index < 4; index += 1) {
              await records.write(
                [PARENT, ".system_generated", "messages", `a-task-${index}.json`],
                {
                  sender: `${PARENT}/task-${index}`,
                  content: "x".repeat(900),
                },
              );
            }
            await records.child("child-done", "call_done", "SUBAGENT_STATE_KILLED");
            await records.write([PARENT, ".system_generated", "messages", "z-report.json"], {
              sender: "child-done",
              content: "Completed successfully",
            });
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 75);
            });
          });

          // Poll 1: hits the byte budget before reading every message, so `child-done`
          // must not be prematurely marked `killed` (interrupted).
          const cold = yield* readAntigravityChildren(records.profile, PARENT, cacheOptions);
          expect(cold.available).toBe(true);
          if (!cold.available) return;
          expect(cold.unreadable).toBeGreaterThan(0);
          expect(antigravityChildOf(cold, "call_done")?.state).not.toBe("killed");

          // Subsequent warm polls reuse cached messages at 0 byte budget until all files are read.
          let final: AntigravityChildrenReading = cold;
          for (
            let attempt = 0;
            attempt < 4 && final.available && final.unreadable > 0;
            attempt += 1
          ) {
            final = yield* readAntigravityChildren(records.profile, PARENT, cacheOptions);
          }
          expect(final.available).toBe(true);
          if (!final.available) return;
          expect(final.unreadable).toBe(0);
          expect(antigravityChildOf(final, "call_done")).toMatchObject({
            state: "reported",
            report: "Completed successfully",
          });
        }),
      ),
  );
});

describe("readAntigravityChildren, refused folders", () => {
  it.live("counts a child inbox that is a link as unread, not as empty", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        const elsewhere = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "agy-child-elsewhere-")),
        );
        yield* Effect.promise(async () => {
          await records.child("child-a", "call_a");
          const inbox = path.join(records.brain, "child-a", ".system_generated", "messages");
          await rm(inbox, { recursive: true });
          await symlinkDir(elsewhere, inbox);
        });
        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        // The child is still running, tied to no launch, and the reading says it's incomplete.
        expect(summary(reading)).toEqual({ running: ["child-a:?"], reported: [], killed: [] });
        expect(reading.available && reading.unreadable).toBe(1);
        // A parent inbox that is a link makes the whole reading unavailable.
        yield* Effect.promise(() =>
          symlinkDir(elsewhere, path.join(records.brain, PARENT, ".system_generated", "messages")),
        );
        expect(yield* readAntigravityChildren(records.profile, PARENT)).toEqual({
          available: false,
          reason: "unreadable",
        });
        yield* Effect.promise(() => rm(elsewhere, { recursive: true, force: true }));
      }),
    ),
  );
});

describe("openAntigravityProfileFile", () => {
  it.live("refuses a file reached through a folder swapped for a link after the check", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        const elsewhere = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "agy-child-elsewhere-")),
        );
        const logs = path.join(records.brain, "child-a", ".system_generated", "logs");
        yield* Effect.promise(async () => {
          await records.write(
            ["child-a", ".system_generated", "logs", "transcript.jsonl"],
            "ours\n",
          );
          await mkdir(path.join(elsewhere, "logs"), { recursive: true });
          await writeFile(path.join(elsewhere, "logs", "transcript.jsonl"), "theirs\n");
        });
        const segments = ["brain", "child-a", ".system_generated", "logs", "transcript.jsonl"];
        // The path checks out, then a folder on it becomes a link out of the profile.
        const swapped = yield* Effect.promise(() =>
          openAntigravityProfileFile(records.profile, segments, async () => {
            await rename(logs, `${logs}.moved`);
            await symlinkDir(path.join(elsewhere, "logs"), logs);
          }),
        );
        expect(swapped).toBe("refused");
        // Put back, the same file opens, and is told apart once swapped again.
        const opened = yield* Effect.promise(async () => {
          await removeDirLink(logs);
          await rename(`${logs}.moved`, logs);
          return openAntigravityProfileFile(records.profile, segments);
        });
        if (typeof opened === "string") throw new Error(`expected a file, got ${opened}`);
        expect(yield* Effect.promise(() => opened.stillHeld())).toBe(true);
        // Windows NTFS natively refuses renaming an ancestor directory of an open file handle.
        if (process.platform !== "win32") {
          yield* Effect.promise(async () => {
            await rename(logs, `${logs}.moved`);
            await symlinkDir(path.join(elsewhere, "logs"), logs);
          });
          expect(yield* Effect.promise(() => opened.stillHeld())).toBe(false);
        }
        yield* Effect.promise(async () => {
          await opened.handle.close();
          await rm(elsewhere, { recursive: true, force: true });
        });
      }),
    ),
  );
});

describe("removeAntigravityConversationTree", () => {
  it.live(
    "removes the conversation and verified children while skipping spoofed and protected sessions",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          const conversations = path.join(records.profile, "antigravity-acp", "conversations");
          const exists = (file: string) =>
            import("node:fs/promises").then((fs) =>
              fs
                .access(file)
                .then(() => true)
                .catch(() => false),
            );
          const seedConversation = async (id: string) => {
            await mkdir(conversations, { recursive: true });
            await writeFile(path.join(conversations, `${id}.pb`), "pb");
            await writeFile(path.join(conversations, `${id}.db`), "db");
            await writeFile(path.join(conversations, `${id}.db-wal`), "wal");
            await writeFile(path.join(conversations, `${id}.db-shm`), "shm");
          };

          yield* Effect.promise(async () => {
            await seedConversation(PARENT);
            await seedConversation("child-verified");
            await seedConversation("child-protected");
            await seedConversation("child-spoofed");
            await seedConversation("unrelated-session");

            // Verified child: subagent JSON matches filename AND child inbox has message from PARENT.
            await records.child("child-verified", "call_verified");
            // Protected child: verified, but still bound to another live thread.
            await records.child("child-protected", "call_protected");
            // Spoofed child: listed in parent subagents folder, but no inbox message from PARENT.
            await records.write([PARENT, ".system_generated", "subagents", "child-spoofed.json"], {
              conversationId: "child-spoofed",
              state: "SUBAGENT_STATE_ALIVE",
            });
            await records.write(["child-spoofed", ".system_generated", "messages", "other.json"], {
              sender: "some-other-parent",
              content: "not from parent",
            });
          });

          yield* removeAntigravityConversationTree(
            records.profile,
            PARENT,
            new Set(["child-protected"]),
          );

          // Parent and verified child are deleted.
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${PARENT}.db`))),
          ).toBe(false);
          expect(yield* Effect.promise(() => exists(path.join(records.brain, PARENT)))).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "child-verified.db"))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(records.brain, "child-verified"))),
          ).toBe(false);

          // Protected, spoofed, and unrelated sessions stay intact.
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "child-protected.db"))),
          ).toBe(true);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "child-spoofed.db"))),
          ).toBe(true);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "unrelated-session.db"))),
          ).toBe(true);
        }),
      ),
  );

  it.live(
    "drains and deletes all 127 verified direct children at the tree cap without orphaning",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          const conversations = path.join(records.profile, "antigravity-acp", "conversations");
          const exists = (file: string) =>
            import("node:fs/promises").then((fs) =>
              fs
                .access(file)
                .then(() => true)
                .catch(() => false),
            );
          yield* Effect.promise(async () => {
            await mkdir(conversations, { recursive: true });
            await writeFile(path.join(conversations, `${PARENT}.db`), "db");
            for (let index = 0; index < 127; index += 1) {
              const childId = `child-${String(index).padStart(3, "0")}`;
              await writeFile(path.join(conversations, `${childId}.db`), "db");
              await records.child(childId, `call_${index}`);
            }
          });

          yield* removeAntigravityConversationTree(records.profile, PARENT);

          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${PARENT}.db`))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "child-000.db"))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, "child-126.db"))),
          ).toBe(false);
        }),
      ),
  );

  it.live(
    "reads swarm/members.json and board.jsonl for batch workers and cleans them up on delete",
    () =>
      withProfile((records) =>
        Effect.gen(function* () {
          const workerOne = "11111111-1111-4000-8000-111111111111";
          const workerTwo = "22222222-2222-4000-8000-222222222222";
          const workerKilled = "33333333-3333-4000-8000-333333333333";
          const conversations = path.join(records.profile, "antigravity-acp", "conversations");
          const exists = (file: string) =>
            import("node:fs/promises").then((fs) =>
              fs
                .access(file)
                .then(() => true)
                .catch(() => false),
            );
          const batchArgs = {
            action: "add",
            name: "shard",
            brief: "Inspect shard",
            tasks: ["First shard", "Second shard"],
          };
          const writeWorker = async (
            id: string,
            name: string,
            callId: string,
            args: Record<string, unknown>,
            reply: string,
          ) => {
            await writeFile(path.join(conversations, `${id}.db`), "db");
            await records.write([PARENT, ".system_generated", "subagents", `${id}.json`], {
              conversationId: id,
              subagentDescriptor: { typeName: "self", role: `Swarm Worker (${name})` },
              state: "SUBAGENT_STATE_ALIVE",
            });
            await records.write([id, ".system_generated", "messages", "launch.json"], {
              sender: PARENT,
              content: `Task for ${name}`,
              sourceMetadata: {
                tool: {
                  conversationId: PARENT,
                  toolCall: { id: callId, name: "swarm", argumentsJson: JSON.stringify(args) },
                },
              },
            });
            await records.write(
              [id, ".system_generated", "logs", "transcript.jsonl"],
              `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: reply })}\n`,
            );
          };

          yield* Effect.promise(async () => {
            await mkdir(conversations, { recursive: true });
            await writeFile(path.join(conversations, `${PARENT}.db`), "db");
            await writeWorker(workerOne, "shard-1", "call_batch", batchArgs, "shard-1 finished");
            await writeWorker(workerTwo, "shard-2", "call_batch", batchArgs, "shard-2 working");
            await writeWorker(
              workerKilled,
              "retired",
              "call_retired",
              { action: "add", name: "retired", brief: "Old task" },
              "stopped",
            );
            await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
              title: "Shard audit",
              members: {
                coordinator: {
                  conversation_id: PARENT,
                  role: "coordinator",
                  wake_mode: "mentions",
                },
                "shard-1": {
                  conversation_id: workerOne,
                  role: "worker",
                  model: "gemini-4-neon",
                  wake_mode: "mentions",
                },
                "shard-2": {
                  conversation_id: workerTwo,
                  role: "worker",
                  model: "gemini-4-neon",
                  wake_mode: "working",
                },
                retired: {
                  conversation_id: workerKilled,
                  role: "worker",
                  desired_state: "KILLED",
                  phase: "KILLED",
                  wake_mode: "working",
                },
              },
            });
            await records.write(
              [PARENT, ".system_generated", "swarm", "board.jsonl"],
              [
                JSON.stringify({
                  seq: 1,
                  agent: "coordinator",
                  kind: "brief",
                  text: "@shard-1 go",
                }),
                JSON.stringify({
                  seq: 2,
                  agent: "shard-1",
                  text: "@coordinator [done] First shard is clean.",
                }),
              ].join("\n") + "\n",
            );
          });

          const reading = yield* readAntigravityChildren(records.profile, PARENT);
          expect(reading.available).toBe(true);
          const batch = antigravityChildrenOf(reading, "call_batch").toSorted((left, right) =>
            (left.memberName ?? "").localeCompare(right.memberName ?? ""),
          );
          expect(batch.map((entry) => [entry.memberName, entry.state, entry.parked])).toEqual([
            ["shard-1", "reported", true],
            ["shard-2", "working", undefined],
          ]);
          const shardOne = antigravityChildOf(
            reading,
            antigravitySwarmEntryId("call_batch", "shard-1"),
          );
          expect(shardOne?.launch).toEqual({
            role: "@shard-1",
            prompt: "Inspect shard\n\nFirst shard",
            model: "gemini-4-neon",
            memberName: "shard-1",
          });
          expect(shardOne?.report).toBe("@coordinator [done] First shard is clean.");
          expect(antigravityChildOf(reading, "call_retired")?.state).toBe("killed");

          const transcript = yield* antigravityChildTranscript(
            records.profile,
            PARENT,
            antigravitySwarmEntryId("call_batch", "shard-1"),
          );
          expect(transcript?.child.conversationId).toBe(workerOne);
          expect(transcript?.entries.map((entry) => entry.text)).toContain("shard-1 finished");

          // A retained Round 1 inbox report must not mask Round 2 `wake_mode: "working"`,
          // and a newer board `[done]` post takes precedence when the worker parks again.
          yield* Effect.promise(async () => {
            await records.report(workerOne, "Stale round 1 inbox report");
            await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
              members: {
                coordinator: {
                  conversation_id: PARENT,
                  role: "coordinator",
                  wake_mode: "mentions",
                },
                "shard-1": {
                  conversation_id: workerOne,
                  role: "worker",
                  model: "gemini-4-neon",
                  wake_mode: "working",
                },
              },
            });
          });
          const roundTwoWorking = yield* readAntigravityChildren(records.profile, PARENT);
          expect(
            antigravityChildOf(roundTwoWorking, antigravitySwarmEntryId("call_batch", "shard-1"))
              ?.state,
          ).toBe("working");
          yield* Effect.promise(async () => {
            await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
              members: {
                coordinator: {
                  conversation_id: PARENT,
                  role: "coordinator",
                  wake_mode: "mentions",
                },
                "shard-1": {
                  conversation_id: workerOne,
                  role: "worker",
                  model: "gemini-4-neon",
                  wake_mode: "mentions",
                },
              },
            });
            await records.write(
              [PARENT, ".system_generated", "swarm", "board.jsonl"],
              `${JSON.stringify({ seq: 3, agent: "shard-1", text: "@coordinator [done] Round 2 complete." })}\n`,
            );
          });
          const roundTwoDone = yield* readAntigravityChildren(records.profile, PARENT);
          expect(
            antigravityChildOf(roundTwoDone, antigravitySwarmEntryId("call_batch", "shard-1")),
          ).toMatchObject({
            state: "reported",
            parked: true,
            report: "@coordinator [done] Round 2 complete.",
          });

          // Cap untrusted huge `n` values in swarm add arguments.
          expect(antigravityChildLaunches({ action: "add", name: "w", n: 1e9 })).toHaveLength(64);

          // Corrupt members.json counts as unreadable so active workers aren't guessed done.
          yield* Effect.promise(() =>
            records.write([PARENT, ".system_generated", "swarm", "members.json"], "{broken"),
          );
          const brokenReading = yield* readAntigravityChildren(records.profile, PARENT);
          expect(brokenReading.available && brokenReading.unreadable > 0).toBe(true);

          // Restore members.json with an extra spoofed entry that appears in BOTH
          // `subagents/` and `members.json` without child-side inbox proof: it must survive.
          const spoofed = "44444444-4444-4000-8000-444444444444";
          yield* Effect.promise(async () => {
            await writeFile(path.join(conversations, `${spoofed}.db`), "db");
            await records.write([PARENT, ".system_generated", "subagents", `${spoofed}.json`], {
              conversationId: spoofed,
              subagentDescriptor: { typeName: "self", role: "Swarm Worker (spoofed)" },
              state: "SUBAGENT_STATE_ALIVE",
            });
            await records.write([spoofed, ".system_generated", "messages", "launch.json"], {
              sender: "other-parent",
              content: "Belongs elsewhere",
            });
            await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
              members: {
                coordinator: { conversation_id: PARENT, role: "coordinator" },
                "shard-1": { conversation_id: workerOne, role: "worker" },
                "shard-2": { conversation_id: workerTwo, role: "worker" },
                retired: { conversation_id: workerKilled, role: "worker" },
                spoofed: { conversation_id: spoofed, role: "worker" },
              },
            });
          });
          yield* removeAntigravityConversationTree(records.profile, PARENT);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${workerOne}.db`))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${workerTwo}.db`))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${workerKilled}.db`))),
          ).toBe(false);
          expect(
            yield* Effect.promise(() => exists(path.join(conversations, `${spoofed}.db`))),
          ).toBe(true);
        }),
      ),
  );

  it.live("discovers a worker recorded only in swarm/members.json without a subagents folder", () =>
    withProfile((records) =>
      Effect.gen(function* () {
        const workerOnly = "55555555-5555-4000-8000-555555555555";
        yield* Effect.promise(async () => {
          await records.write([PARENT, ".system_generated", "swarm", "members.json"], {
            members: {
              coordinator: { conversation_id: PARENT, role: "coordinator", wake_mode: "mentions" },
              solo: {
                conversation_id: workerOnly,
                role: "worker",
                model: "gemini-4-neon",
                wake_mode: "mentions",
              },
            },
          });
          await records.write(
            [PARENT, ".system_generated", "swarm", "board.jsonl"],
            `${JSON.stringify({ seq: 1, agent: "solo", text: "@coordinator [done] Solo report." })}\n`,
          );
          await records.write([workerOnly, ".system_generated", "messages", "launch.json"], {
            sender: PARENT,
            content: "Check solo module",
            sourceMetadata: {
              tool: {
                conversationId: PARENT,
                toolCall: {
                  id: "call_solo",
                  name: "swarm",
                  argumentsJson: JSON.stringify({
                    action: "add",
                    name: "solo",
                    brief: "Check solo module",
                  }),
                },
              },
            },
          });
          await records.write(
            [workerOnly, ".system_generated", "logs", "transcript.jsonl"],
            `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Solo transcript step" })}\n`,
          );
        });

        const reading = yield* readAntigravityChildren(records.profile, PARENT);
        expect(reading.available).toBe(true);
        expect(antigravityChildOf(reading, "call_solo")).toMatchObject({
          conversationId: workerOnly,
          state: "reported",
          parked: true,
          report: "@coordinator [done] Solo report.",
          launch: { role: "@solo", model: "gemini-4-neon" },
        });
        const transcript = yield* antigravityChildTranscript(records.profile, PARENT, "call_solo");
        expect(transcript?.child.conversationId).toBe(workerOnly);
        expect(transcript?.entries.map((entry) => entry.text)).toContain("Solo transcript step");
      }),
    ),
  );
});

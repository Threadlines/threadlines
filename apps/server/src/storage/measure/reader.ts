// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - owns raw child processes
/**
 * One child process that reads folder sizes: the Node worker or the Mac
 * helper. Both answer the same messages (protocol.ts).
 *
 * @module storage/measure/reader
 */
import * as NodeChildProcess from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import * as Schema from "effect/Schema";

import { HELPER_CWD } from "../../preview/processCwd.ts";
import {
  ReaderMessage,
  type FolderMeasured,
  type FolderRequest,
  type ReaderMessage as Message,
} from "./protocol.ts";

/** A dead network mount can hold a read forever, so a reader that says nothing this long is given up. */
const SILENCE_LIMIT_MS = 120_000;
const START_LIMIT_MS = 30_000;
/**
 * Silence is counted in ticks, not by the clock: a laptop that wakes up after
 * an hour has seen one tick, not an hour of silence.
 */
const TICKS = 20;
/** Longer than any real answer. Only a program that isn't ours prints this much without a line end. */
const MAX_LINE_CHARS = 256 * 1024 * 1024;
const KILL_WAIT_MS = 3_000;

export class ReaderStopped extends Error {}

const isReaderMessage = Schema.is(ReaderMessage);

interface Pending {
  readonly id: number;
  readonly onFiles: (files: number) => void;
  readonly resolve: (measured: FolderMeasured | null) => void;
  readonly reject: (cause: ReaderStopped) => void;
}

export class FolderReader {
  /** Settles when the reader says it is ready, or fails when it can't start. */
  readonly ready: Promise<void>;
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly send: (request: FolderRequest) => void;
  private readonly closed: Promise<void>;
  private readonly settleReady: { resolve: () => void; reject: (cause: ReaderStopped) => void };
  private pending: Pending | null = null;
  private isReady = false;
  private stoppedBy: ReaderStopped | null = null;
  private silentTicks = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  private constructor(
    child: NodeChildProcess.ChildProcess,
    send: (request: FolderRequest) => void,
    limits: ReaderLimits,
  ) {
    this.child = child;
    this.send = send;
    let resolve!: () => void;
    let reject!: (cause: ReaderStopped) => void;
    this.ready = new Promise<void>((onReady, onStopped) => {
      resolve = onReady;
      reject = onStopped;
    });
    this.ready.catch(() => undefined);
    this.settleReady = { resolve, reject };
    this.closed = new Promise((done) => {
      child.once("exit", () => done());
      // A program that never started has no exit.
      child.once("error", () => {
        if (child.pid === undefined) done();
      });
    });
    child.on("error", () => this.fail("could not be started or reached"));
    child.on("exit", (code, signal) => this.fail(`exited (${signal ?? code ?? "unknown"})`));
    this.watch(limits.startMs ?? START_LIMIT_MS);
    void this.ready.then(
      () => this.watch(limits.silenceMs ?? SILENCE_LIMIT_MS),
      () => undefined,
    );
  }

  /** The server's own `storage-scan-worker`, forked as DictationEngine forks its worker. */
  static forkWorker(entry: string, limits: ReaderLimits = {}): FolderReader {
    const child = NodeChildProcess.fork(entry, ["storage-scan-worker"], {
      cwd: HELPER_CWD,
      execPath: process.execPath,
      // Not inherited: `node --watch src/bin.ts` would hand the worker a watch of its own.
      execArgv: [],
      env: {
        ...process.env,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const reader = new FolderReader(
      child,
      (request) => {
        child.send(request, (cause) => {
          if (cause) reader.fail("could not be reached");
        });
      },
      limits,
    );
    child.on("message", (message) => reader.receive(message));
    return reader;
  }

  static startHelper(path: string, limits: ReaderLimits = {}): FolderReader {
    const child = NodeChildProcess.spawn(path, [], {
      cwd: HELPER_CWD,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const reader = new FolderReader(
      child,
      (request) => child.stdin.write(`${JSON.stringify(request)}\n`),
      limits,
    );
    // It can go away between two writes. The exit says so.
    child.stdin.on("error", () => undefined);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const lines = (rest + decoder.write(chunk)).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          reader.fail("printed something that is not an answer");
          return;
        }
        reader.receive(message);
      }
      if (rest.length > MAX_LINE_CHARS) reader.fail("printed something that is not an answer");
    });
    return reader;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get stopped(): boolean {
    return this.stoppedBy !== null;
  }

  /** One folder at a time. Null when this reader can't do it but is otherwise fine. */
  measure(
    request: FolderRequest,
    onFiles: (files: number) => void,
  ): Promise<FolderMeasured | null> {
    return new Promise((resolve, reject) => {
      if (this.stoppedBy !== null) {
        reject(this.stoppedBy);
        return;
      }
      this.silentTicks = 0;
      this.pending = { id: request.id, onFiles, resolve, reject };
      this.send(request);
    });
  }

  /** Resolves once the process is gone, or after a few seconds if the system holds on to it. */
  async stop(): Promise<void> {
    this.fail("was stopped");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, KILL_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private receive(message: unknown): void {
    if (this.stoppedBy !== null) return;
    if (!isReaderMessage(message)) {
      this.fail("sent something that is not an answer");
      return;
    }
    this.silentTicks = 0;
    this.accept(message);
  }

  private accept(message: Message): void {
    if (message.type === "ready") {
      this.isReady = true;
      this.settleReady.resolve();
      return;
    }
    const pending = this.pending;
    if (pending === null || pending.id !== message.id) {
      this.fail("answered something it was not asked");
      return;
    }
    if (message.type === "progress") {
      pending.onFiles(message.files);
      return;
    }
    this.pending = null;
    pending.resolve(message.type === "measured" ? message.measured : null);
  }

  private watch(limitMs: number): void {
    clearInterval(this.timer);
    if (this.stoppedBy !== null) return;
    this.silentTicks = 0;
    this.timer = setInterval(() => {
      if (this.isReady && this.pending === null) return;
      this.silentTicks += 1;
      if (this.silentTicks > TICKS) this.fail("stopped answering");
    }, limitMs / TICKS);
    this.timer.unref();
  }

  private fail(reason: string): void {
    if (this.stoppedBy !== null) return;
    this.stoppedBy = new ReaderStopped(`The folder reader ${reason}.`);
    clearInterval(this.timer);
    this.settleReady.reject(this.stoppedBy);
    this.pending?.reject(this.stoppedBy);
    this.pending = null;
    // Nothing in it needs a tidy end, and a busy walk would not hear a softer signal.
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }
}

export interface ReaderLimits {
  readonly startMs?: number;
  readonly silenceMs?: number;
}

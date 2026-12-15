/**
 * Subscription-only Codex runner for prompt-suggestion A/B benchmarks.
 *
 * Spawns one isolated `codex app-server` in an empty temp dir using
 * `~/.threadlines-evals/codex` (verified by `checkCodexEvalSetup()`), then runs
 * read-only, tool-free turns at `effort: "low"` for each prompt variant.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

import {
  checkCodexEvalSetup,
  EVAL_CODEX_HOME,
  EvalSetupError,
  subscriptionOnlyEnvironment,
} from "../toolUse/isolation.ts";

const INCLUDED_PERSONAL_PLANS = new Set(["free", "go", "plus", "pro", "prolite", "promax"]);
import {
  buildSuggestionEvalPrompt,
  evaluateSuggestion,
  type AutomatedFlags,
  type PromptSuggestionEvalCase,
  type PromptVariant,
} from "./cases.ts";

export interface SampleOutcome {
  readonly caseId: string;
  readonly variantId: PromptVariant["id"];
  readonly sampleIndex: number;
  readonly raw: string;
  readonly sanitized: string | null;
  readonly latencyMs: number;
  readonly sawToolCall: boolean;
  readonly error: string | null;
  readonly flags: AutomatedFlags;
}

interface PendingRpc {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  text: string;
  sawToolCall: boolean;
  readonly resolve: (result: { text: string; sawToolCall: boolean }) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

class CodexEvalClient {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly cwd: string;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly turnsByThread = new Map<string, ActiveTurn>();
  private nextId = 0;
  private buffer = "";

  private constructor(child: ChildProcessByStdio<Writable, Readable, null>, cwd: string) {
    this.child = child;
    this.cwd = cwd;
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    child.on("exit", (code) => {
      const err = new Error(`codex app-server exited (${code ?? "signal"})`);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.pending.clear();
      for (const turn of this.turnsByThread.values()) {
        clearTimeout(turn.timer);
        turn.reject(err);
      }
      this.turnsByThread.clear();
    });
  }

  static async start(binaryPath = "codex"): Promise<CodexEvalClient> {
    await checkCodexEvalSetup(binaryPath);
    const cwd = fs.mkdtempSync(nodePath.join(os.tmpdir(), "threadlines-prompt-bench-"));
    const child = spawn(binaryPath, ["app-server"], {
      cwd,
      env: { ...subscriptionOnlyEnvironment(), CODEX_HOME: EVAL_CODEX_HOME },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const client = new CodexEvalClient(child, cwd);
    await client.request("initialize", {
      clientInfo: { name: "threadlines-prompt-bench", version: "0" },
      capabilities: { experimentalApi: true },
    });
    client.notify("initialized", {});
    try {
      const limits = (await client.request("account/rateLimits/read", {})) as {
        rateLimits?: { planType?: string | null };
      };
      const planType = limits.rateLimits?.planType ?? undefined;
      if (planType === undefined || !INCLUDED_PERSONAL_PLANS.has(planType)) {
        throw new EvalSetupError(
          `Codex eval account plan "${planType ?? "unknown"}" is not a known personal included plan; stopping to avoid usage-based charges.`,
        );
      }
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  private onData(chunk: Buffer) {
    this.buffer += chunk.toString();
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length > 0) {
        this.onLine(line);
      }
      nl = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to an RPC request we sent.
    if (typeof message.id === "number" && message.method === undefined) {
      const entry = this.pending.get(message.id);
      if (entry) {
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error !== undefined) {
          entry.reject(new Error(JSON.stringify(message.error)));
        } else {
          entry.resolve((message.result as Record<string, unknown>) ?? {});
        }
      }
      return;
    }

    // Server-initiated request (for example an approval request): always decline so no tool runs.
    if (message.id !== undefined && typeof message.method === "string") {
      const params = (message.params as Record<string, unknown> | undefined) ?? {};
      const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
      if (threadId) {
        const turn = this.turnsByThread.get(threadId);
        if (turn) turn.sawToolCall = true;
      }
      this.child.stdin.write(
        `${JSON.stringify({ id: message.id, result: { decision: "decline" } })}\n`,
      );
      return;
    }

    // Notification
    const method = typeof message.method === "string" ? message.method : "";
    const params = (message.params as Record<string, unknown> | undefined) ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    const turn = this.turnsByThread.get(threadId);
    if (!turn) return;

    if (method === "item/agentMessage/delta") {
      if (typeof params.delta === "string") {
        turn.text += params.delta;
      }
      return;
    }
    if (method === "item/started") {
      const item = params.item as { type?: string } | undefined;
      if (
        item?.type !== undefined &&
        item.type !== "agentMessage" &&
        item.type !== "userMessage" &&
        item.type !== "reasoning"
      ) {
        turn.sawToolCall = true;
      }
      return;
    }
    if (method === "item/completed") {
      const item = params.item as { type?: string; text?: string } | undefined;
      if (
        item?.type === "agentMessage" &&
        typeof item.text === "string" &&
        turn.text.length === 0
      ) {
        turn.text = item.text;
      }
      return;
    }
    if (method === "turn/completed") {
      this.turnsByThread.delete(threadId);
      clearTimeout(turn.timer);
      const completedTurn = params.turn as
        | { status?: string; error?: { message?: string } | string | null }
        | undefined;
      const status = completedTurn?.status;
      if (
        (status !== undefined && status !== "completed") ||
        (completedTurn?.error !== undefined && completedTurn.error !== null)
      ) {
        const errorDetail =
          typeof completedTurn?.error === "string"
            ? completedTurn.error
            : (completedTurn?.error?.message ?? `turn ended with status ${status ?? "unknown"}`);
        turn.reject(new Error(errorDetail));
        return;
      }
      turn.resolve({ text: turn.text, sawToolCall: turn.sawToolCall });
    }
  }

  private notify(method: string, params: Record<string, unknown>) {
    this.child.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async sampleOnce(input: {
    readonly model: string;
    readonly effort: string;
    readonly prompt: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly text: string; readonly sawToolCall: boolean }> {
    const started = await this.request("thread/start", {
      cwd: this.cwd,
      model: input.model,
      approvalPolicy: "on-request",
      sandbox: "read-only",
      ephemeral: true,
    });
    const thread = started.thread as { id?: string } | undefined;
    const threadId = thread?.id;
    if (!threadId) {
      throw new Error(`thread/start returned no thread.id: ${JSON.stringify(started)}`);
    }

    const timeoutMs = input.timeoutMs ?? 45_000;
    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    const completion = new Promise<{ text: string; sawToolCall: boolean }>((resolve, reject) => {
      completionTimer = setTimeout(() => {
        this.turnsByThread.delete(threadId);
        reject(new Error(`Turn timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.turnsByThread.set(threadId, {
        text: "",
        sawToolCall: false,
        resolve,
        reject,
        timer: completionTimer,
      });
    });

    try {
      await this.request("turn/start", {
        threadId,
        model: input.model,
        effort: input.effort,
        input: [{ type: "text", text: input.prompt }],
      });
    } catch (error) {
      if (completionTimer !== undefined) clearTimeout(completionTimer);
      this.turnsByThread.delete(threadId);
      // Prevent unhandled rejection if the timer fired right as turn/start failed.
      void completion.catch(() => {});
      throw error;
    }

    return completion;
  }

  close() {
    this.child.kill();
    fs.rmSync(this.cwd, { recursive: true, force: true });
  }
}

export async function runPromptSuggestionBenchmark(input: {
  readonly model: string;
  readonly effort: string;
  readonly cases: ReadonlyArray<PromptSuggestionEvalCase>;
  readonly variants: ReadonlyArray<PromptVariant>;
  readonly samplesPerVariant: number;
  readonly concurrency: number;
  readonly onProgress?: (done: number, total: number, outcome: SampleOutcome) => void;
}): Promise<ReadonlyArray<SampleOutcome>> {
  const client = await CodexEvalClient.start();
  try {
    interface Job {
      readonly testCase: PromptSuggestionEvalCase;
      readonly variant: PromptVariant;
      readonly sampleIndex: number;
    }
    const jobs: Array<Job> = [];
    for (let sampleIndex = 0; sampleIndex < input.samplesPerVariant; sampleIndex += 1) {
      for (const testCase of input.cases) {
        // Alternate variant order per case/sample to avoid ordering bias.
        const orderedVariants =
          (jobs.length + sampleIndex) % 2 === 0 ? input.variants : [...input.variants].reverse();
        for (const variant of orderedVariants) {
          jobs.push({ testCase, variant, sampleIndex });
        }
      }
    }

    const outcomes: Array<SampleOutcome> = [];
    let cursor = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= jobs.length) return;
        const job = jobs[index]!;
        const startedAt = Date.now();
        let raw = "";
        let sawToolCall = false;
        let error: string | null = null;
        try {
          const prompt = buildSuggestionEvalPrompt(job.variant.instructions, job.testCase.messages);
          const result = await client.sampleOnce({
            model: input.model,
            effort: input.effort,
            prompt,
          });
          raw = result.text;
          sawToolCall = result.sawToolCall;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        const latencyMs = Date.now() - startedAt;
        const flags = evaluateSuggestion(job.testCase, raw);
        const outcome: SampleOutcome = {
          caseId: job.testCase.id,
          variantId: job.variant.id,
          sampleIndex: job.sampleIndex,
          raw,
          sanitized: flags.sanitized ?? null,
          latencyMs,
          sawToolCall,
          error,
          flags,
        };
        outcomes.push(outcome);
        done += 1;
        input.onProgress?.(done, jobs.length, outcome);
      }
    };

    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(input.concurrency, jobs.length)) }, () => worker()),
    );
    return outcomes;
  } finally {
    client.close();
  }
}

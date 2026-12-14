import * as NodeOS from "node:os";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";

import {
  CODEX_SCHEDULED_PROBE_TTL_MS,
  codexScheduledProbeCacheabilityReason,
  codexScheduledProbeReuseOutcome,
  earliestCodexUsageResetMs,
  isCacheableCodexScheduledProbe,
  makeCodexScheduledProbeRunner,
  readDirectoryTreeSignature,
  resolveEffectiveCodexProbeHome,
  shouldReuseCodexScheduledProbe,
  type CachedCodexScheduledProbe,
} from "./CodexDriver.ts";

function makeCodexSnapshot(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.177.3",
    status: "ready",
    auth: {
      status: "authenticated",
      type: "chatgpt",
    },
    checkedAt: "2026-12-13T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "codex-rate-limits",
      checkedAt: "2026-12-13T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          primary: { usedPercent: 10, remainingPercent: 90, resetsAt: 1_800_000_000 },
        },
      ],
    },
    ...overrides,
  };
}

describe("CodexDriver scheduled probe caching", () => {
  it.effect(
    "resolves effective Codex home from explicit homePath, then CODEX_HOME, then ~/.codex",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        assert.equal(
          resolveEffectiveCodexProbeHome(path, "/explicit/codex", { CODEX_HOME: "/env/codex" }),
          path.resolve("/explicit/codex"),
        );
        assert.equal(
          resolveEffectiveCodexProbeHome(path, "", { CODEX_HOME: "/env/codex" }),
          path.resolve("/env/codex"),
        );
        assert.equal(
          resolveEffectiveCodexProbeHome(path, "   ", {}),
          path.resolve(path.join(NodeOS.homedir(), ".codex")),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("extracts the earliest usage reset timestamp across primary, secondary, and scoped windows", () => {
    const earliest = earliestCodexUsageResetMs({
      source: "codex-rate-limits",
      checkedAt: "2026-12-13T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          primary: { usedPercent: 20, remainingPercent: 80, resetsAt: 1_800_005_000 },
          secondary: { usedPercent: 10, remainingPercent: 90, resetsAt: 1_800_009_000 },
          scoped: [
            {
              scopeLabel: "spark",
              usedPercent: 5,
              remainingPercent: 95,
              resetsAt: 1_800_001_000,
            },
          ],
        },
      ],
    });
    assert.equal(earliest, 1_800_001_000_000);
  });

  it("caches confirmed missing binaries and complete ready probes, but skips transient failures", () => {
    const missingSnapshot = makeCodexSnapshot({
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      accountUsage: undefined,
    });
    assert.isTrue(isCacheableCodexScheduledProbe(missingSnapshot, { binaryPresent: false }));
    assert.isFalse(isCacheableCodexScheduledProbe(missingSnapshot, { binaryPresent: true }));

    // Direct ChatGPT requires non-empty accountUsage.limits so failed rate-limit RPCs
    // (including token-history-only snapshots) retry on the next tick.
    assert.isTrue(isCacheableCodexScheduledProbe(makeCodexSnapshot(), { binaryPresent: true }));
    assert.isFalse(
      isCacheableCodexScheduledProbe(makeCodexSnapshot({ accountUsage: undefined }), {
        binaryPresent: true,
      }),
    );
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: "2026-12-13T00:00:00.000Z",
            limits: [],
          },
        }),
        { binaryPresent: true },
      ),
    );
    // Failed modelProvider/list responses stay uncached so routing recovers promptly.
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: {
            status: "authenticated",
            type: "chatgpt",
            modelProviderUnknown: true,
          },
        }),
        { binaryPresent: true },
      ),
    );

    // Gateway ChatGPT and API key accounts do not depend on ChatGPT rate-limit RPCs.
    assert.isTrue(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: {
            status: "authenticated",
            type: "chatgpt",
            modelProvider: { id: "azure", name: "Azure" },
          },
          accountUsage: undefined,
        }),
        { binaryPresent: true },
      ),
    );
    assert.isTrue(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({
          auth: { status: "authenticated", type: "apiKey" },
          accountUsage: undefined,
        }),
        { binaryPresent: true },
      ),
    );

    // Unauthenticated and warning states stay uncached for prompt recovery.
    assert.isFalse(
      isCacheableCodexScheduledProbe(
        makeCodexSnapshot({ status: "warning", auth: { status: "unauthenticated" } }),
        { binaryPresent: true },
      ),
    );
  });

  it("reuses ready probes within TTL, refreshes before the 15-minute deadline, and invalidates on reset or signature change", () => {
    const checkedAtMs = 1_700_000_000_000;
    const readyCached: CachedCodexScheduledProbe = {
      signature: "sig-1",
      snapshot: makeCodexSnapshot(),
      checkedAtMs,
      earliestResetMs: checkedAtMs + 7 * 60_000,
    };

    // Reused at +5 minutes (first scheduled tick).
    assert.isTrue(shouldReuseCodexScheduledProbe(readyCached, "sig-1", checkedAtMs + 5 * 60_000));
    // Invalidated when signature changes.
    assert.isFalse(shouldReuseCodexScheduledProbe(readyCached, "sig-2", checkedAtMs + 5 * 60_000));
    // Invalidated early when a usage window resets before TTL.
    assert.isFalse(shouldReuseCodexScheduledProbe(readyCached, "sig-1", checkedAtMs + 7 * 60_000));
    // Invalidated at TTL (9 minutes, so the second 5-minute tick at +10m refreshes with 5m headroom).
    const noEarlyReset: CachedCodexScheduledProbe = {
      ...readyCached,
      earliestResetMs: undefined,
    };
    assert.isFalse(
      shouldReuseCodexScheduledProbe(
        noEarlyReset,
        "sig-1",
        checkedAtMs + CODEX_SCHEDULED_PROBE_TTL_MS,
      ),
    );

    // Confirmed missing binary stays cached across ticks until signature changes.
    const missingCached: CachedCodexScheduledProbe = {
      signature: "missing-sig",
      snapshot: makeCodexSnapshot({
        installed: false,
        status: "error",
        auth: { status: "unknown" },
        accountUsage: undefined,
      }),
      checkedAtMs,
      earliestResetMs: undefined,
    };
    assert.isTrue(
      shouldReuseCodexScheduledProbe(missingCached, "missing-sig", checkedAtMs + 60 * 60_000),
    );
    assert.isFalse(
      shouldReuseCodexScheduledProbe(missingCached, "installed-sig", checkedAtMs + 60 * 60_000),
    );
  });

  it.effect("invalidates skill tree signatures when a nested SKILL.md is edited in place", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "codex-skills-sig-",
        });
        const skillDir = path.join(rootDir, "example");
        const skillFile = path.join(skillDir, "SKILL.md");
        yield* fileSystem.makeDirectory(skillDir, { recursive: true });
        yield* fileSystem.writeFileString(skillFile, "# Example\nShort description.\n");

        const before = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        const same = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        assert.equal(before, same);

        yield* fileSystem.writeFileString(
          skillFile,
          "# Example\nUpdated longer description for in-place edit.\n",
        );
        const after = yield* readDirectoryTreeSignature(fileSystem, path, rootDir);
        assert.notEqual(before, after);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("reports non-sensitive cacheability and reuse outcomes for every scheduled probe path", () => {
    const missingSnapshot = makeCodexSnapshot({
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      accountUsage: undefined,
    });
    assert.equal(
      codexScheduledProbeCacheabilityReason(missingSnapshot, { binaryPresent: false }),
      "cacheable",
    );
    assert.equal(
      codexScheduledProbeCacheabilityReason(missingSnapshot, { binaryPresent: true }),
      "not_installed_binary_present",
    );
    assert.equal(
      codexScheduledProbeCacheabilityReason(
        makeCodexSnapshot({ status: "warning", auth: { status: "unauthenticated" } }),
        { binaryPresent: true },
      ),
      "not_ready",
    );
    assert.equal(
      codexScheduledProbeCacheabilityReason(
        makeCodexSnapshot({
          auth: { status: "authenticated", type: "chatgpt", modelProviderUnknown: true },
        }),
        { binaryPresent: true },
      ),
      "model_provider_unknown",
    );
    assert.equal(
      codexScheduledProbeCacheabilityReason(makeCodexSnapshot({ accountUsage: undefined }), {
        binaryPresent: true,
      }),
      "missing_rate_limits",
    );

    const checkedAtMs = 1_700_000_000_000;
    const cached: CachedCodexScheduledProbe = {
      signature: "sig-a",
      snapshot: makeCodexSnapshot(),
      checkedAtMs,
      earliestResetMs: checkedAtMs + 6 * 60_000,
    };
    assert.equal(codexScheduledProbeReuseOutcome(undefined, "sig-a", checkedAtMs), "miss_empty");
    assert.equal(
      codexScheduledProbeReuseOutcome(cached, "sig-b", checkedAtMs + 60_000),
      "miss_signature",
    );
    assert.equal(
      codexScheduledProbeReuseOutcome(cached, "sig-a", checkedAtMs + 6 * 60_000),
      "miss_reset",
    );
    assert.equal(
      codexScheduledProbeReuseOutcome(
        { ...cached, earliestResetMs: undefined },
        "sig-a",
        checkedAtMs + CODEX_SCHEDULED_PROBE_TTL_MS,
      ),
      "miss_ttl",
    );
    assert.equal(codexScheduledProbeReuseOutcome(cached, "sig-a", checkedAtMs + 5 * 60_000), "hit");
  });

  it.effect(
    "records unified outcome and store attributes on CodexDriver.scheduledCheckProvider across hits, stored misses, and mid-probe signature changes",
    () =>
      Effect.gen(function* () {
        const recordedSpans: Array<{
          readonly name: string;
          readonly attributes: ReadonlyMap<string, unknown>;
        }> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (span.sampled) {
                recordedSpans.push({
                  name: span.name,
                  attributes: new Map(span.attributes),
                });
              }
            };
            return span;
          },
        });

        let signature = "sig-1";
        let mutateSignatureDuringProbe = false;
        let probeRuns = 0;
        const runner = makeCodexScheduledProbeRunner({
          isEnabled: () => true,
          readProbeSignature: Effect.sync(() => ({ signature, binaryPresent: true })),
          runProbe: Effect.sync(() => {
            probeRuns += 1;
            if (mutateSignatureDuringProbe) {
              signature = "sig-mutated";
            }
            return makeCodexSnapshot();
          }),
        });

        yield* Effect.gen(function* () {
          // 1. Initial scheduled probe misses empty cache and stores.
          yield* runner.scheduledCheckProvider;
          // 2. Second scheduled probe hits the cache without running checkProvider.
          yield* runner.scheduledCheckProvider;
          // 3. Signature changes before probe, and changes again mid-probe.
          signature = "sig-2";
          mutateSignatureDuringProbe = true;
          yield* runner.scheduledCheckProvider;
          // 4. Because mid-probe mutation cleared the cache, the next call misses empty.
          mutateSignatureDuringProbe = false;
          yield* runner.scheduledCheckProvider;
        }).pipe(Effect.withTracer(tracer));

        assert.equal(probeRuns, 3);
        const scheduledSpans = recordedSpans.filter(
          (span) => span.name === "CodexDriver.scheduledCheckProvider",
        );
        const checkSpans = recordedSpans.filter(
          (span) => span.name === "CodexDriver.checkProvider",
        );
        assert.equal(scheduledSpans.length, 4);
        assert.equal(checkSpans.length, 3);

        assert.equal(scheduledSpans[0]!.attributes.get("codex.probeCache.outcome"), "miss_empty");
        assert.equal(scheduledSpans[0]!.attributes.get("codex.probeCache.store"), "stored");

        assert.equal(scheduledSpans[1]!.attributes.get("codex.probeCache.outcome"), "hit");
        assert.equal(scheduledSpans[1]!.attributes.get("codex.probeCache.store"), "reused");

        assert.equal(
          scheduledSpans[2]!.attributes.get("codex.probeCache.outcome"),
          "miss_signature",
        );
        assert.equal(
          scheduledSpans[2]!.attributes.get("codex.probeCache.store"),
          "signature_changed_during_probe",
        );

        assert.equal(scheduledSpans[3]!.attributes.get("codex.probeCache.outcome"), "miss_empty");
        assert.equal(scheduledSpans[3]!.attributes.get("codex.probeCache.store"), "stored");
      }),
  );
});

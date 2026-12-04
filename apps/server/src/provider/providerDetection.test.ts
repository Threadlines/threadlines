import { constants, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  ACP_REGISTRY_BUILT_IN_AGENT_IDS,
  ACP_REGISTRY_REPLACED_AGENTS,
} from "@threadlines/shared/acpRegistry";
import type { CommandFileSystem } from "@threadlines/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { THREADLINES_ACP_CLIENT_INFO } from "./acp/acpClientInfo.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import { freshOrCurrentSnapshot } from "./freshProviderSnapshot.ts";
import { detectProviderBinary } from "./providerDetection.ts";

/** A filesystem holding exactly `executables` (and `plainFiles`, which cannot run). */
function fakeFileSystem(
  executables: ReadonlyArray<string>,
  plainFiles: ReadonlyArray<string> = [],
): CommandFileSystem {
  return {
    isFile: (filePath) => executables.includes(filePath) || plainFiles.includes(filePath),
    canAccess: (filePath, mode) => {
      if (mode === constants.X_OK && !executables.includes(filePath)) {
        throw new Error("EACCES");
      }
      return true;
    },
  };
}

describe("detectProviderBinary", () => {
  it("finds a bare name in the Windows CLI installer folders only for drivers that search them", () => {
    const input = {
      binaryPath: "agent",
      env: {
        PATH: "C:\\Windows",
        PATHEXT: ".EXE;.CMD",
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      },
      platform: "win32" as const,
      fileSystem: fakeFileSystem(["C:\\Users\\me\\AppData\\Local\\cursor-agent\\agent.exe"]),
    };

    expect(detectProviderBinary({ ...input, knownCliDirs: true })).toEqual({
      status: "found",
      path: "C:\\Users\\me\\AppData\\Local\\cursor-agent\\agent.exe",
    });
    expect(detectProviderBinary(input)).toEqual({ status: "notFound" });
  });

  it("requires a configured path to be an executable file, as spawning does", () => {
    const fileSystem = fakeFileSystem(["/opt/codex/bin/codex"], ["/opt/codex/README"]);

    expect(
      detectProviderBinary({
        binaryPath: "/opt/codex/bin/codex",
        env: { PATH: "" },
        platform: "linux",
        fileSystem,
      }),
    ).toEqual({ status: "found", path: "/opt/codex/bin/codex" });
    expect(
      detectProviderBinary({
        binaryPath: "/opt/codex/README",
        env: { PATH: "" },
        platform: "linux",
        fileSystem,
      }),
    ).toEqual({ status: "notFound" });
  });

  it("asks the driver's own fallback only for a bare name PATH lacks", () => {
    const fallback = () => "/home/me/.opencode/bin/opencode";
    const input = { env: { PATH: "/usr/bin" }, platform: "linux" as const, fallback };

    expect(
      detectProviderBinary({ ...input, binaryPath: "opencode", fileSystem: fakeFileSystem([]) }),
    ).toEqual({ status: "found", path: "/home/me/.opencode/bin/opencode" });
    expect(
      detectProviderBinary({
        ...input,
        binaryPath: "opencode",
        fileSystem: fakeFileSystem(["/usr/bin/opencode"]),
      }),
    ).toEqual({ status: "found", path: "/usr/bin/opencode" });
    expect(
      detectProviderBinary({
        ...input,
        binaryPath: "/missing/opencode",
        fileSystem: fakeFileSystem([]),
      }),
    ).toEqual({ status: "notFound" });
  });
});

describe("provider and orchestration architectural invariants", () => {
  it("never spoofs ACP clientInfo and keeps registry built-in/replaced maps synced with BUILT_IN_DRIVERS", () => {
    expect(THREADLINES_ACP_CLIENT_INFO.name).toBe("threadlines");
    const driverKinds = new Set(BUILT_IN_DRIVERS.map((driver) => String(driver.driverKind)));
    for (const [agentId, driverKind] of Object.entries(ACP_REGISTRY_REPLACED_AGENTS)) {
      expect(ACP_REGISTRY_BUILT_IN_AGENT_IDS.has(agentId), agentId).toBe(false);
      expect(driverKinds.has(String(driverKind)), `${agentId} -> ${String(driverKind)}`).toBe(true);
    }
  });

  it("keeps orchestration decider.ts pure (no Node built-ins, drivers, or persistence imports)", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../orchestration/decider.ts", import.meta.url)),
      "utf8",
    );
    const forbidden: string[] = [];
    for (const match of source.matchAll(/\bimport\b[^"']*?\bfrom\s+["']([^"']+)["']/g)) {
      const specifier = match[1] ?? "";
      if (
        specifier.startsWith("node:") ||
        specifier.includes("/provider/Drivers/") ||
        specifier.includes("/persistence/") ||
        specifier === "effect/FileSystem" ||
        specifier === "effect/process"
      ) {
        forbidden.push(specifier);
      }
    }
    expect(forbidden).toEqual([]);
  });

  it("keeps private credential files out of shared account overlay lists across Codex, Claude, and Grok", () => {
    const privateCredentials = [
      "auth.json",
      "secrets",
      ".credentials.json",
      ".claude.json",
      "mcp_credentials.json",
    ];
    for (const relativePath of [
      "./Drivers/CodexHomeLayout.ts",
      "./Drivers/ClaudeAccountFolder.ts",
      "./grok/GrokAccountFolder.ts",
    ]) {
      const source = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
      const sharedBlocks = [
        ...source.matchAll(/const\s+SHARED_(?:DIRECTORIES|FILES)\s*=\s*\[([\s\S]*?)\]\s*as const/g),
      ]
        .map((match) => match[1] ?? "")
        .join("\n");
      for (const secretFile of privateCredentials) {
        expect(sharedBlocks, `${relativePath} shared list contains ${secretFile}`).not.toContain(
          `"${secretFile}"`,
        );
      }
    }
  });

  it("lets a timed-out freshOrCurrentSnapshot refresh finish in the background without interruption", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<boolean>();
        const value = yield* freshOrCurrentSnapshot(
          Effect.gen(function* () {
            yield* Deferred.await(release);
            yield* Deferred.succeed(completed, true);
            return "fresh";
          }),
          Effect.succeed("current"),
          "10 millis",
        );
        yield* Deferred.succeed(release, undefined);
        const finished = yield* Deferred.await(completed);
        return { value, finished };
      }),
    );
    expect(result).toEqual({ value: "current", finished: true });
  });
});

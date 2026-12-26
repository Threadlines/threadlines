// @effect-diagnostics nodeBuiltinImport:off - builds npm packages and inspects the installed files
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { DownloadFetch } from "../managedRuntime/VerifiedDownload.ts";
import { makeTar } from "../testUtils/archiveFixtures.ts";
import { installOpenCodeDownload, openCodePackages } from "./OpenCodeDownload.ts";

const VERSION = "2.6.7";

/** npm's registry with one build per name, each program holding its own name. */
function registry(input: {
  readonly builds: ReadonlyArray<string>;
  readonly program: string;
  /** Changes what is served without changing the hash npm lists. */
  readonly tamper?: (archive: Buffer) => Buffer;
}) {
  const requests: Array<string> = [];
  const files = new Map<string, () => Response>();
  const optionalDependencies: Record<string, string> = {};
  for (const build of input.builds) {
    const archive = zlib.gzipSync(
      makeTar([
        { name: "package/package.json", data: Buffer.from("{}") },
        { name: `package/bin/${input.program}`, data: Buffer.from(build), mode: 0o755 },
      ]),
    );
    const tarball = `https://registry.npmjs.org/${build}/-/${VERSION}.tgz`;
    const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
    optionalDependencies[build] = VERSION;
    files.set(`https://registry.npmjs.org/${encodeURIComponent(build)}/${VERSION}`, () =>
      Response.json({ dist: { tarball, integrity } }),
    );
    files.set(
      tarball,
      () => new Response(new Uint8Array(input.tamper ? input.tamper(archive) : archive)),
    );
  }
  files.set("https://registry.npmjs.org/%40opencode%2Fcli/latest", () =>
    Response.json({ version: VERSION, optionalDependencies }),
  );
  const fetch: DownloadFetch = async (url) => {
    requests.push(url);
    return files.get(url)?.() ?? new Response("not found", { status: 404 });
  };
  return { fetch, requests };
}

const tempHome = Effect.acquireRelease(
  Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "threadlines-opencode-"))),
  (dir) => Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })),
);
const read = (path: string) => Effect.promise(() => NodeFS.readFile(path, "utf8"));
const list = (path: string) => Effect.promise(() => NodeFS.readdir(path));

describe("openCodePackages", () => {
  it("picks the build for the computer, and an older-processor build after it", () => {
    const packages = (
      platform: NodeJS.Platform,
      arch: string,
      libc: "glibc" | "musl" = "glibc",
      env: NodeJS.ProcessEnv = {},
    ) =>
      openCodePackages({ platform, arch, env, libc }).map((name) =>
        name.replace("@opencode/cli-", ""),
      );
    assert.deepEqual(packages("win32", "x64"), ["windows-x64", "windows-x64-baseline"]);
    assert.deepEqual(packages("linux", "x64", "musl"), [
      "linux-x64-musl",
      "linux-x64-baseline-musl",
    ]);
    // Threadlines for x64, emulated on an ARM PC.
    const armPc = { PROCESSOR_IDENTIFIER: "ARMv8 (64-bit) Family 8 Model 1 Revision 201" };
    assert.deepEqual(packages("win32", "x64", "glibc", armPc), [
      "windows-arm64",
      "windows-arm64-baseline",
      "windows-x64-baseline",
    ]);
  });
});

describe("installOpenCodeDownload", () => {
  it.live("replaces the copy that is there, also on Windows, and leaves nothing behind", () =>
    Effect.gen(function* () {
      for (const [platform, program, build] of [
        ["linux", "opencode", "@opencode/cli-linux-x64"],
        ["win32", "opencode.exe", "@opencode/cli-windows-x64"],
      ] as const) {
        const home = yield* tempHome;
        const target = NodePath.join(home, ".opencode", "bin", program);
        const { fetch } = registry({ builds: [build], program });
        const install = installOpenCodeDownload({
          target,
          env: {},
          platform,
          arch: "x64",
          libc: "glibc",
          fetch,
          start: async () => VERSION,
        });
        assert.deepEqual(yield* install, { output: `OpenCode ${VERSION} is installed.` });
        yield* Effect.promise(() => NodeFS.writeFile(target, "an older OpenCode"));
        yield* install;
        assert.equal(yield* read(target), build);
        assert.deepEqual(yield* list(NodePath.dirname(target)), [program]);
        assert.deepEqual(yield* list(NodePath.join(home, ".opencode")), ["bin"]);
      }
    }).pipe(Effect.scoped),
  );

  it.live.skipIf(process.platform !== "win32")("replaces OpenCode while it is running", () =>
    Effect.gen(function* () {
      const home = yield* tempHome;
      const program = "opencode.exe";
      const target = NodePath.join(home, ".opencode", "bin", program);
      yield* Effect.promise(async () => {
        await NodeFS.mkdir(NodePath.dirname(target), { recursive: true });
        await NodeFS.copyFile(process.execPath, target);
      });
      const running = spawn(target, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], {
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
      });
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (running.exitCode !== null || !running.kill()) return;
          await once(running, "exit");
        }),
      );
      yield* Effect.promise(() => once(running.stdout, "data"));

      const build = "@opencode/cli-windows-x64";
      yield* installOpenCodeDownload({
        target,
        env: {},
        platform: "win32",
        arch: "x64",
        fetch: registry({ builds: [build], program }).fetch,
        start: async () => VERSION,
      });
      assert.equal(yield* read(target), build);
      assert.isNull(running.exitCode);
    }).pipe(Effect.scoped),
  );

  it.live("tries the build for older processors when the first doesn't start", () =>
    Effect.gen(function* () {
      const home = yield* tempHome;
      const target = NodePath.join(home, ".opencode", "bin", "opencode");
      const builds = ["@opencode/cli-linux-x64", "@opencode/cli-linux-x64-baseline"];
      const { fetch } = registry({ builds, program: "opencode" });
      yield* installOpenCodeDownload({
        target,
        env: {},
        platform: "linux",
        arch: "x64",
        libc: "glibc",
        fetch,
        start: async (program) => {
          if (!(await NodeFS.readFile(program, "utf8")).endsWith("-baseline")) {
            throw new Error("Illegal instruction");
          }
        },
      });
      assert.equal(yield* read(target), "@opencode/cli-linux-x64-baseline");
    }).pipe(Effect.scoped),
  );

  it.live(
    "puts back a program that was set aside and never replaced, and deletes only its own files",
    () =>
      Effect.gen(function* () {
        const home = yield* tempHome;
        const bin = NodePath.join(home, ".opencode", "bin");
        yield* Effect.promise(async () => {
          await NodeFS.mkdir(bin, { recursive: true });
          // Threadlines closed between moving the old program away and the new one in.
          await NodeFS.writeFile(
            NodePath.join(bin, ".threadlines-previous-1a2b3c4d"),
            "the old one",
          );
          await NodeFS.writeFile(
            NodePath.join(bin, "opencode.exe.old-1.18.34"),
            "someone's backup",
          );
        });
        yield* installOpenCodeDownload({
          target: NodePath.join(bin, "opencode.exe"),
          env: {},
          platform: "win32",
          arch: "x64",
          fetch: async () => {
            throw new Error("offline");
          },
        }).pipe(Effect.flip);
        assert.equal(yield* read(NodePath.join(bin, "opencode.exe")), "the old one");
        assert.sameMembers(yield* list(bin), ["opencode.exe", "opencode.exe.old-1.18.34"]);
      }).pipe(Effect.scoped),
  );

  it.live("keeps the installed copy when the download isn't the one npm lists", () =>
    Effect.gen(function* () {
      const home = yield* tempHome;
      const target = NodePath.join(home, ".opencode", "bin", "opencode");
      yield* Effect.promise(async () => {
        await NodeFS.mkdir(NodePath.dirname(target), { recursive: true });
        await NodeFS.writeFile(target, "the OpenCode in use");
      });
      const { fetch } = registry({
        builds: ["@opencode/cli-linux-x64"],
        program: "opencode",
        tamper: (archive) => Buffer.concat([archive, Buffer.from("more")]),
      });
      let started = false;
      const error = yield* installOpenCodeDownload({
        target,
        env: {},
        platform: "linux",
        arch: "x64",
        libc: "glibc",
        fetch,
        start: async () => {
          started = true;
        },
      }).pipe(Effect.flip);
      assert.equal(error.reason, "checksum");
      assert.isFalse(started);
      assert.equal(yield* read(target), "the OpenCode in use");
      assert.deepEqual(yield* list(NodePath.join(home, ".opencode")), ["bin"]);
    }).pipe(Effect.scoped),
  );

  // Run by Desktop Smoke on Windows. Downloads about 130 MB.
  it.live.runIf(process.env.THREADLINES_LIVE_OPENCODE_DOWNLOAD === "1")(
    "installs the OpenCode npm has now, twice, and it runs from where it was put",
    () =>
      Effect.gen(function* () {
        const home = yield* tempHome;
        const program = process.platform === "win32" ? "opencode.exe" : "opencode";
        const target = NodePath.join(home, ".opencode", "bin", program);
        yield* installOpenCodeDownload({ target, env: { HOME: home, USERPROFILE: home } });
        const { output } = yield* installOpenCodeDownload({ target, env: { HOME: home } });
        const { stdout } = yield* Effect.promise(() =>
          promisify(execFile)(target, ["--version"], { env: { ...process.env, HOME: home } }),
        );
        const version = /\d+\.\d+\.\d+/u.exec(stdout)?.[0];
        assert.isDefined(version);
        assert.equal(output, `OpenCode ${version} is installed.`);
        assert.deepEqual(yield* list(NodePath.dirname(target)), [program]);
      }).pipe(Effect.scoped),
    600_000,
  );
});

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { placesSource, readSteamLibraries, readSteamManifest } from "./places.ts";
import { describeSource, GB, hostAt, size } from "./testKit.ts";

const folders = (home: string) =>
  Effect.succeed({
    baseDir: `${home}/.threadlines`,
    stateDir: `${home}/.threadlines/userdata`,
    worktrees: [`${home}/.threadlines/worktrees`],
  });

describe("folders that are only shown", () => {
  it.effect("leave out what macOS asks permission for", () =>
    Effect.gen(function* () {
      const home = "/Users/me";
      const source = placesSource({
        host: hostAt(home),
        ask: () => assert.fail("asked"),
        folders: folders(home),
      });
      const { requests } = yield* source.collect;
      const guarded =
        /^\/Users\/me\/(?:Documents|Desktop|Downloads|Pictures|Movies|Music|\.Trash|Library\/(?:Containers|Group Containers|Messages|Mail|Mobile Documents|Photos))(?:\/|$)/u;
      for (const { path } of requests) {
        assert.isFalse(guarded.test(path), path);
        assert.isTrue(path !== home && !home.startsWith(`${path}/`), path);
      }
      const own = requests.find(({ key }) => key.startsWith("agent:threadlines#"));
      assert.isTrue(own?.skip?.includes(`${home}/.threadlines/worktrees`));
    }),
  );

  it.effect("have no rows, so nothing here can be deleted", () =>
    Effect.gen(function* () {
      const source = placesSource({
        host: hostAt("/Users/me"),
        ask: () => Effect.succeed(null),
        folders: folders("/Users/me"),
      });
      const { lines, items } = yield* describeSource(
        source,
        new Map([
          ["agent:claude#0", size("/Users/me/.claude", 9)],
          ["agent:codex#0", size("/Users/me/.codex", null)],
          ["agent:pi#0", size("/Users/me/.pi", 0.001)],
          ["agent:cursor#0", size("/Users/me/.cursor", 1, { missing: true })],
        ]),
      );
      assert.deepStrictEqual(items, []);
      assert.deepStrictEqual(
        lines.map(({ title, bytes, note }) => [title, bytes, note]),
        [
          ["Codex", null, "Could not read"],
          ["Claude", 9 * GB, undefined],
        ],
      );
      const { clear } = yield* source.collect;
      assert.isNull(
        clear({
          itemId: "agent:claude",
          partIds: null,
          paths: [],
          sizes: new Map(),
          scannedFromMs: 0,
          progress: () => Effect.void,
        }),
      );
    }),
  );

  it.effect("come from the registry on Windows", () =>
    Effect.gen(function* () {
      const source = placesSource({
        host: hostAt("C:\\Users\\me", "win32"),
        ask: () =>
          Effect.succeed(
            JSON.stringify({
              wsl: [{ name: "Ubuntu", path: "C:\\Users\\me\\wsl\\ubuntu" }],
              games: [
                { launcher: "Riot", path: "C:\\Riot Games\\Game" },
                { launcher: "Riot", path: "C:\\" },
                { launcher: "Riot", path: "D:/Riot Games/Other" },
              ],
              steam: null,
              personal: [
                { name: "Documents", path: "C:\\Users\\me\\OneDrive\\Documents" },
                { name: "Fonts", path: "C:\\Windows\\Fonts" },
              ],
            }),
          ),
        folders: folders("C:\\Users\\me"),
      });
      const { requests } = yield* source.collect;
      const paths = new Map(requests.map(({ key, path }) => [key, path]));
      assert.strictEqual(paths.get("wsl:Ubuntu#0"), "C:\\Users\\me\\wsl\\ubuntu");
      assert.strictEqual(paths.get("games:Riot#0"), "C:\\Riot Games\\Game");
      assert.isFalse(paths.has("games:Riot#1"));
      assert.isTrue(paths.has("personal:Documents#0"));
      assert.isFalse([...paths.values()].includes("C:\\Windows\\Fonts"));
    }),
  );

  it("reads Steam's files", () => {
    assert.strictEqual(
      readSteamManifest('"AppState"\n{\n\t"appid"\t\t"440"\n\t"SizeOnDisk"\t\t"123456789"\n}'),
      123_456_789,
    );
    assert.isNull(readSteamManifest("{}"));
    assert.deepStrictEqual(
      readSteamLibraries(
        '"libraryfolders"\n{\n"0"\n{\n"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n}\n"1"\n{\n"path"\t\t"D:\\\\Games"\n}\n}',
      ),
      ["C:\\Program Files (x86)\\Steam", "D:\\Games"],
    );
  });
});

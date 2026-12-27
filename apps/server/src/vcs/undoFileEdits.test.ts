import { execFileSync, spawnSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";

import { undoFileEdits } from "./undoFileEdits.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** Undoes the turns, each a file before and after it, in what the file is now. */
const undo = async (input: {
  /** What git does with line endings, for `.gitattributes`. */
  readonly attribute: "text" | "-text" | "text=auto";
  /** The file was added before that. Then `text=auto` leaves its endings alone. */
  readonly addedBefore?: boolean;
  readonly turns: ReadonlyArray<readonly [before: string, after: string]>;
  readonly now: string;
}) => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "undo-file-edits-"));
  tempDirs.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "core.autocrlf", "false");
  git("config", "core.safecrlf", "false");
  const snapshot = (text: string) => {
    NodeFS.writeFileSync(NodePath.join(cwd, "app.ts"), text);
    git("add", "app.ts");
    return git("write-tree");
  };
  if (input.addedBefore) snapshot(input.turns[0]?.[0] ?? "");
  NodeFS.writeFileSync(NodePath.join(cwd, ".gitattributes"), `* ${input.attribute}\n`);
  const steps = input.turns.map(([before, after]) => ({
    toCommit: snapshot(before),
    fromCommit: snapshot(after),
  }));
  return Effect.runPromise(
    undoFileEdits({
      content: Buffer.from(input.now),
      path: "app.ts",
      steps: steps.toReversed(),
      git: (args, { stdin }) =>
        Effect.sync(() => {
          const { status, stdout, stderr } = spawnSync("git", args, {
            cwd,
            encoding: "utf8",
            input: stdin,
          });
          return {
            exitCode: status ?? 1,
            stdout,
            stderr,
            stdoutTruncated: false,
            stderrTruncated: false,
          } as never;
        }),
    }),
  );
};

describe("undoFileEdits", () => {
  it.each<{ name: string; undone: string | null } & Parameters<typeof undo>[0]>([
    {
      name: "keeps the user's copy of the agent's line when only its ending differs",
      attribute: "-text",
      turns: [["head\ntail\n", "head\nagent\ntail\n"]],
      now: "head\nagent\r\nuser\nagent\ntail\n",
      undone: "head\nagent\r\nuser\ntail\n",
    },
    {
      name: "puts a Unix line back as it was, below a Windows line of the user's",
      attribute: "-text",
      turns: [["head\nremoved\ntail\n", "head\ntail\n"]],
      now: "user\r\ntail\n",
      undone: "user\r\nremoved\ntail\n",
    },
    {
      name: "leaves an extra carriage return in a line alone",
      attribute: "text",
      turns: [["old\r\nodd\r\r\nend\r\n", "agent\r\nodd\r\r\nend\r\n"]],
      now: "agent\r\nodd\r\r\nuser\r\n",
      undone: "old\r\nodd\r\r\nuser\r\n",
    },
    {
      name: "leaves a carriage return at the very end alone",
      attribute: "text",
      turns: [["old\r\nkept\r\nend\r", "agent\r\nkept\r\nend\r"]],
      now: "agent\r\nuser\r\nend\r",
      undone: "old\r\nuser\r\nend\r",
    },
    {
      name: "puts Windows lines back into a file emptied between turns",
      attribute: "text",
      turns: [
        ["old\r\nkept\r\n", "kept\r\n"],
        ["", "agent\r\n"],
      ],
      now: "agent\r\n",
      undone: "old\r\n",
    },
    {
      name: "tells repeated lines apart in a file with both line endings",
      attribute: "text",
      turns: [["one\r\ntwo\r\n", "one\r\ntwo\r\n}\r\n"]],
      now: "one\r\n}\nuser\r\ntwo\r\n}\r\n",
      undone: "one\r\n}\nuser\r\ntwo\r\n",
    },
    {
      name: "tells them apart when git leaves the file as it is for a stray return",
      attribute: "text=auto",
      turns: [["head\n", "head\nagent\n"]],
      now: "head\r\r\nagent\nhead\r\nagent\r\n",
      undone: "head\r\r\nhead\r\nagent\r\n",
    },
    {
      name: "tells the agent's line with an extra carriage return from the user's",
      attribute: "text",
      turns: [["head\r\n", "head\r\nagent\r\r\n"]],
      now: "head\r\nagent\r\r\nuser\r\nagent\r\n",
      undone: "head\r\nuser\r\nagent\r\n",
    },
    {
      name: "refuses rather than take a line above the agent's out instead",
      attribute: "-text",
      turns: [["}\r\n", "}\r\n}\n"]],
      now: "}\r\nuser\r\n",
      undone: null,
    },
    {
      name: "refuses rather than give a line two carriage returns",
      attribute: "text=auto",
      addedBefore: true,
      turns: [["one\r\ntwo\r\n", "one\ntwo\n"]],
      now: "one\r\ntwo\r\nuser\r\n",
      undone: null,
    },
    {
      name: "refuses rather than take a user's line out of a file stored with both",
      attribute: "text=auto",
      addedBefore: true,
      turns: [["}\none\r\n}\none\n", "}\none\r\n}\none\n}\n"]],
      now: "}\none\r\n}\nuser\n",
      undone: null,
    },
  ])("$name", async ({ undone, ...input }) => {
    expect(await undo(input)).toBe(undone);
  });
});

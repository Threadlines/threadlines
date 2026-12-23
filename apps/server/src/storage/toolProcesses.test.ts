import { assert, describe, it } from "@effect/vitest";

import {
  busyTool,
  ELECTRON_BUILDER,
  GRADLE,
  HOMEBREW,
  NODE_INSTALLERS,
  NPM,
  PIP,
  PNPM,
  runsFromFolder,
  SWIFT,
  UV,
  XCODE,
} from "./toolProcesses.ts";

let pid = 100;
const row = (command: string, ppid = 1) => ({ pid: (pid += 1), ppid, command });

describe("busyTool", () => {
  it("finds a tool however it was started", () => {
    const cases = [
      [NPM, "npm install"],
      [NPM, "node /opt/homebrew/bin/npm ci"],
      [
        NPM,
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" install',
      ],
      [NPM, "npx create-thing"],
      [PNPM, "node /usr/local/lib/node_modules/pnpm/bin/pnpm.cjs install --frozen-lockfile"],
      [PNPM, "C:\\Users\\me\\AppData\\Local\\pnpm\\pnpm.exe add left-pad"],
      [PIP, "/usr/bin/python3 -m pip install requests"],
      [PIP, "/usr/local/bin/pip3.12 download x"],
      [UV, "uv sync"],
      [SWIFT, "/Applications/Xcode.app/Contents/Developer/usr/bin/swift-build -c release"],
      [XCODE, "/Applications/Xcode-26.1.app/Contents/MacOS/Xcode"],
      [HOMEBREW, "/bin/bash -p /opt/homebrew/Library/Homebrew/brew.sh install jq"],
      [
        GRADLE,
        "/usr/bin/java -cp gradle-launcher.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.1",
      ],
      [ELECTRON_BUILDER, "node node_modules/.bin/electron-builder --win"],
    ] as const;
    for (const [tool, command] of cases) {
      assert.strictEqual(busyTool([row(command)], [tool]), tool, command);
    }
  });

  it("does not mistake a path, or another tool, for it", () => {
    const rows = [
      row("vim /Users/me/npm-notes/readme.md"),
      row("node /Users/me/project/node_modules/npm-run-all/index.js"),
      row("tail -f /Users/me/pipeline.log"),
      row("/usr/bin/python3 server.py"),
      row("node uvu.js"),
    ];
    assert.isNull(busyTool(rows, [...NODE_INSTALLERS, PIP, UV, HOMEBREW, GRADLE]));
  });

  it("lets a dev server's parent be, and not a start that has nothing under it yet", () => {
    const parent = row("npm run dev");
    assert.isNull(busyTool([parent, row("node vite", parent.pid)], [NPM]));
    assert.strictEqual(busyTool([parent], [NPM]), NPM);
    const install = row("npm install");
    assert.strictEqual(busyTool([install, row("node postinstall.js", install.pid)], [NPM]), NPM);
  });
});

describe("runsFromFolder", () => {
  it("finds a program or a file inside the folder", () => {
    assert.isTrue(
      runsFromFolder(
        [row("/Users/me/.npm/_npx/1/node_modules/.bin/x")],
        "/Users/me/.npm",
        "darwin",
      ),
    );
    assert.isTrue(
      runsFromFolder(
        [row('"c:/users/ME/AppData/Local/ms-playwright/chromium-1/chrome.exe" --x')],
        "C:\\Users\\me\\AppData\\Local\\ms-playwright",
        "win32",
      ),
    );
    assert.isTrue(runsFromFolder([row("vite --root '/w/app' --x")], "/w/app", "darwin"));
    for (const command of [
      "NODE_PATH=/w/app:/other node x.js",
      'sh -c "(cd /w/app)"',
      'sh -c "cd /w/app; npm start"',
      "watch /w/app,/other",
    ]) {
      assert.isTrue(runsFromFolder([row(command)], "/w/app", "darwin"), command);
    }
    for (const command of [
      `node x.js ${JSON.stringify({ root: "C:\\Work\\José 1\\src" })}`,
      "node --import file:///C:/Work/Jos%C3%A9%201/hook.mjs 100%",
      "bash -c 'node /c/Work/José 1/server.js'",
    ]) {
      assert.isTrue(runsFromFolder([row(command)], "C:\\Work\\José 1", "win32"), command);
    }
    assert.isFalse(runsFromFolder([row("ls /Users/me/.npmrc")], "/Users/me/.npm", "darwin"));
    assert.isFalse(runsFromFolder([row("vite /w/app-2 /w/app.old")], "/w/app", "darwin"));
  });
});

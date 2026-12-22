import { describe, expect, it } from "vite-plus/test";

import { lastPrintedLine, looksLikeInputPrompt } from "./terminalText";

describe("lastPrintedLine", () => {
  it("reads the newest line as the screen shows it", () => {
    const esc = String.fromCharCode(0x1b);
    const output = [
      `${esc}]0;vite${String.fromCharCode(0x07)}  VITE v8.0.3  ready`,
      `  ${esc}[32m➜${esc}[39m  Local:   http://localhost:5173/`,
      "Building 10%\rBuilding 55%\rBuilding 100%",
      "",
      "",
    ].join("\r\n");

    expect(lastPrintedLine(output)).toBe("Building 100%");
    expect(lastPrintedLine(output.replace(/Building[^\n]*/u, ""))).toBe(
      "➜  Local:   http://localhost:5173/",
    );
  });

  it("has nothing to say about empty output", () => {
    expect(lastPrintedLine("\r\n\r\n")).toBeNull();
    expect(lastPrintedLine(null)).toBeNull();
  });
});

describe("looksLikeInputPrompt", () => {
  it.each([
    "Proceed? [y/N]",
    "Ok to proceed? (y)",
    "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
    "Enter passphrase for key '/Users/me/.ssh/id_ed25519':",
    "Enter passphrase (empty for no passphrase):",
    "[sudo] password for me:",
    "Username for 'https://github.com':",
    "Press Enter to open github.com in your browser...",
    "Overwrite the existing file?",
    "rm: remove regular file 'report.csv'?",
    "overwrite report.csv? (y/n [n])",
    "? Project name",
  ])("knows '%s' asks for something", (line) => {
    expect(looksLikeInputPrompt(line)).toBe(true);
  });

  it.each([
    "✓ src/auth/password.test.ts (12 tests)",
    "✓ should press Enter to submit (3 ms)",
    "✓ asks before it continues?",
    "should press Enter to submit",
    "Password reset:",
    "Waiting for checks: 14 of 18 done",
    "?? apps/web/src/new.ts",
    "? options.map((option) => option.id)",
    "? Effect.void",
    "press h + enter to show help",
    "RUN  v5.1.1 /Users/me/project",
  ])("leaves '%s' alone", (line) => {
    expect(looksLikeInputPrompt(line)).toBe(false);
  });

  it("has nothing to say without a line", () => {
    expect(looksLikeInputPrompt(null)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import { checkVerdict, endsInEmptySearch } from "./checkVerdict";
import { analyzeShellCommand, failedChecksInOutput } from "./shellCommands";

const verdict = (
  command: string,
  result: { failed?: boolean; exitCode?: number; output?: string } = {},
) =>
  checkVerdict({
    command,
    failed: result.failed ?? false,
    exitCode: result.exitCode,
    output: result.output,
    saysFailed: failedChecksInOutput(analyzeShellCommand(command), result.output).length > 0,
  });

const vitest = (counts: string) =>
  ` Test Files  2 passed (2)\n      Tests  ${counts}\n   Start at  03:47:12\n   Duration  3.48s`;

describe("checkVerdict", () => {
  it("trusts an exit code that is the check's own", () => {
    for (const command of [
      "npm test",
      "cd apps/web && npm test",
      "npm test > test.log 2>&1",
      "npm test 2>&1 && echo done",
      "npm test || exit 1; echo done",
      "npm test || false",
      "set -e; npm test || false; echo done",
      "cd app || exit; npm test",
      "npm test || { echo failed; exit 1; }; exit 0",
      'npm test; rc=$?; rm -f a.log; exit "$rc"',
      "npm run lint && npm test",
      "set -e; npm test; echo done",
      "set -euo pipefail\nnpm test | tail -5\necho done",
      "set -o pipefail; npm test | tail -5",
      "npm test; rc=$?; rm -f a.log; exit $rc",
      "npm test | tail; exit ${PIPESTATUS[0]}",
      "(cd apps/web && npm test)",
      "bash -lc 'cd app && npm test'",
      "ls; npm test # don't stop | here",
      "test -d node_modules || npm ci && npm test",
      's=test:unit; npm run "$s"',
      "cat > a.ts <<'EOF'\nit's | odd; (\nEOF\nnpm test",
      "out=$(npm test 2>&1)",
    ]) {
      expect(verdict(command), command).toBe("passed");
    }
    for (const command of ["npm test", "cd apps/web && npm test", "(cd app && npm test)"]) {
      expect(verdict(command, { failed: true }), command).toBe("failed");
    }
    expect(verdict("time (cd app && npm test)")).toBe("passed");
    expect(verdict("npm test && grep -n TODO a.ts", { exitCode: 0 })).toBe("passed");
    // Antigravity calls a command that exits 1 completed.
    expect(verdict("npm test", { exitCode: 1 })).toBe("failed");
  });

  it("does not call a check passed when the command hid its exit code", () => {
    for (const command of [
      "npm test | tail -5",
      "npm test 2>&1 | grep -E 'Tests' | tail",
      "npm test; git status",
      "npm test\nls",
      "npm test || true",
      "npm test || echo failed",
      "npm test &",
      "npm test & wait",
      "! npm test",
      "(npm test | tail)",
      "time (npm test | tail)",
      // "false" sets the code, but does not keep "echo" from running.
      "npm test || false; echo done",
      // Claude calls this completed when either of them exits 1.
      "npm test && grep -n TODO a.ts",
      "set -e; npm test; diff a.txt b.txt",
      "bash -c 'npm test | tail'",
      'bash -c "npm test; ls"',
      "set -o pipefail; bash -c 'npm test | tail'",
      "for i in 1 2; do npm test; done",
      "if [ -f a ]; then npm test; fi",
      "npm run typecheck | tail; npm test",
      "set -e; npm test && npm run lint; ls",
      "echo $(npm test)",
      'out=$(npm test); echo "$out" | tail',
      // "&" sends the whole chain to the background.
      "npm test > test.log 2>&1 && touch ok &",
      "[ -d node_modules ] || exit 0; npm test",
      "npm test; rc=$?; [ -f skip ] && exit 0; exit $rc",
      'npm test; rc=$?; npm run lint; rc=$?; exit "$rc"',
      "{ npm test; echo done; }",
    ]) {
      expect(verdict(command), command).toBe("unconfirmed");
    }
  });

  it("reads an exit code the command printed", () => {
    const run = 'npm test > out.log 2>&1; echo "exit: $?"; tail -3 out.log';
    expect(verdict(run, { output: "exit: 0\ndone" })).toBe("passed");
    expect(verdict(run, { output: "exit: 1\ndone" })).toBe("failed");
    expect(verdict(run, { output: "done" })).toBe("unconfirmed");
    // This is the code of "tail".
    expect(verdict('npm test | tail; echo "exit: $?"; ls', { output: "exit: 0" })).toBe(
      "unconfirmed",
    );
    const first = 'npm test | tail; echo "exit ${PIPESTATUS[0]}"; ls';
    expect(verdict(first, { output: "exit 0" })).toBe("passed");
    expect(verdict(first, { output: "exit 2" })).toBe("failed");
    const both = "npm run lint; echo rc=$?; npm test; echo rc=$?; ls";
    expect(verdict(both, { output: "rc=0\nrc=0" })).toBe("passed");
    expect(verdict(both, { output: "rc=0\nrc=1" })).toBe("failed");
    // The kept output starts after the first one.
    expect(verdict(both, { output: "rc=0" })).toBe("unconfirmed");
    expect(verdict("npm test; echo $? > status; ls", { output: "0" })).toBe("unconfirmed");
    // A bare number is only sure to be the code when nothing prints after it.
    expect(verdict("npm test; echo $?", { output: "done\n1" })).toBe("failed");
    expect(verdict("npm test; echo $?", { output: "done\n0" })).toBe("passed");
    expect(verdict("npm test; echo $?; wc -l < a.txt", { output: "0" })).toBe("unconfirmed");
  });

  it("goes by what a hidden check printed", () => {
    const run = "npm test 2>&1 | tail -5";
    for (const output of [
      " Test Files  1 failed | 2 passed (3)\n      Tests  1 failed | 11 passed (12)",
      "Tests:       1 failed, 4 passed, 5 total",
      "===== 1 failed, 4 passed in 0.20s =====",
      "test result: FAILED. 3 passed; 1 failed; 0 ignored",
    ]) {
      expect(verdict(run, { output }), output).toBe("failed");
    }
    expect(verdict("tsc | tail", { output: "a.ts(1,2): error TS2322: no" })).toBe("failed");
    expect(verdict("vp lint | tail", { output: "Found 0 warnings and 0 errors." })).toBe(
      "unconfirmed",
    );

    for (const output of [
      vitest("11 passed | 1 skipped (12)"),
      "Test Suites: 1 passed, 1 total\nTests:       1 skipped, 4 passed, 5 total\nSnapshots:   0 total",
      "a.py ....   [100%]\n===== 4 passed in 0.20s =====",
      "....   [100%]\n4 passed in 0.20s",
      "test result: ok. 4 passed; 0 failed; 0 ignored",
    ]) {
      expect(verdict(run, { output }), output).toBe("passed");
    }
    // Stopped partway.
    expect(verdict(run, { output: vitest("131 passed (220)") })).toBe("unconfirmed");
    expect(verdict(run, { output: "  Tests  3 passed (3)\n  Errors  1 error" })).toBe("failed");
    for (const output of [
      "FAIL Required test coverage of 90% not reached. Total coverage: 85.00%\n== 4 passed in 0.20s ==",
      `${vitest("3 passed (3)")}\nERROR: Coverage for lines (80%) does not meet global threshold (90%)`,
      "1 failed, 4 passed in 0.20s",
    ]) {
      expect(verdict(run, { output }), output).toBe("failed");
    }
    // "tail" can cut the line that says a file or the coverage failed.
    for (const output of [
      "      Tests  12 passed (12)\n   Start at  03:47:12\n   Duration  3.48s",
      "4 passed in 0.20s",
      `${vitest("3 passed (3)")}\nerror: Package 'web' not found in the workspace`,
    ]) {
      expect(verdict(run, { output }), output).toBe("unconfirmed");
    }
    // Only the last of several runs, or only the lines that were asked for.
    for (const command of [
      'for suite in unit e2e; do npm test -- "$suite"; done | tail',
      "t() { npm test -- $1 | tail; }; t unit; t e2e",
      "ls tests | xargs -n1 npm test -- | tail",
      "npm test | grep -E 'Test|Start'",
      "npm test | head -20",
      // This is what another run printed.
      "npm test > new.log 2>&1; cat old.log",
      "npm test | tail -2; cat /tmp/last-run",
      "cat new.log; npm test > new.log; ls",
      "(cd app && npm test) > /dev/null; ls",
      "npm test > new.log; grep -E 'Test|Start' new.log",
    ]) {
      expect(verdict(command, { output: vitest("3 passed (3)") }), command).toBe("unconfirmed");
    }
    for (const command of [
      "npm test > new.log 2>&1; tail -5 new.log",
      'npm test > "$LOG" 2>&1; cat "$LOG" | tail -5',
      "(cd app && npm test) > new.log; cat new.log",
      "cat package.json; npm test | tee new.log | tail -5",
    ]) {
      expect(verdict(command, { output: vitest("3 passed (3)") }), command).toBe("passed");
    }
    // The tests' summary says nothing about the types.
    expect(verdict("(tsc; npm test) | tail", { output: "Tests  3 passed (3)" })).toBe(
      "unconfirmed",
    );
    // An exit code of its own outranks text a passing test can print.
    expect(verdict("npm test", { exitCode: 0, output: "Tests  1 failed (1)" })).toBe("passed");
  });

  it("does not blame a check for another command's failure", () => {
    expect(verdict("npm test && git push", { failed: true })).toBe("unconfirmed");
    expect(
      verdict("npm test && git push", {
        failed: true,
        output: `${vitest("3 passed (3)")}\nrejected`,
      }),
    ).toBe("passed");
    expect(verdict("npm test && cat coverage.txt", { failed: true })).toBe("unconfirmed");
    expect(verdict("npm test && exit 1", { failed: true })).toBe("unconfirmed");
    const teed = "set -o pipefail; npm test | tee logs/test.log";
    expect(verdict(teed, { failed: true })).toBe("failed");
    expect(
      verdict(teed, { failed: true, output: "tee: logs/test.log: No such file or directory" }),
    ).toBe("unconfirmed");
    expect(verdict('npm test && git push; echo "exit: $?"', { output: "exit: 1" })).toBe(
      "unconfirmed",
    );
    expect(
      verdict("cd app && npm test", { failed: true, output: "cd: no such file or directory: app" }),
    ).toBe("unconfirmed");
    expect(verdict("set -o pipefail; npm test | head -5", { exitCode: 141 })).toBe("unconfirmed");
    expect(verdict("npm test | grep FAIL", { failed: true })).toBe("unconfirmed");
    expect(endsInEmptySearch("npm test | grep FAIL")).toBe(true);
    expect(endsInEmptySearch("npm test && git push")).toBe(false);
  });

  it("has no result for a command stored without its end", () => {
    const cut = `npm test -- ${"a".repeat(3_987)}...`;
    expect(verdict(cut)).toBe("unconfirmed");
    // The missing end hides the exit code, not what the tests printed.
    expect(verdict(cut, { output: "      Tests  1 failed (1)" })).toBe("failed");
  });

  it("stays quick on commands that never close what they open", () => {
    const start = performance.now();
    for (const text of ["(", "(( ", '"$(', "{ ", "if ", "a | ", "a && ", "$(( ' "]) {
      verdict(`npm test; ${text.repeat(300)}`);
    }
    // CodeQL found that text after a group could match in 2 ** 40 ways.
    for (const group of ["(npm test)", "{ npm test; }", "bash -c 'npm test'"]) {
      for (const redirect of ["&>!", ">a2", "2>&1 ", "> a "]) {
        verdict(`${group}${redirect.repeat(40)} x y`);
      }
    }
    const variables = 'npm test; echo "$red $bold $label $reset $?"';
    verdict(variables, { output: `${"x ".repeat(600)}\n1` });
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

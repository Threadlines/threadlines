import vm from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildPreviewDialogScript, PREVIEW_DIALOG_BINDING } from "./previewDialogScript.ts";
import { parsePasskeyWatchPayload } from "./previewPasskeyWatch.ts";

/** A page with the script in it, whose passkey requests end as `answer` says. */
function makePage(answer: () => Promise<unknown>) {
  const reports: unknown[] = [];
  class CredentialsContainer {
    get(_options: unknown) {
      return answer();
    }
  }
  const page: Record<string, unknown> = {
    CredentialsContainer,
    frames: [],
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
    clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
    [PREVIEW_DIALOG_BINDING]: (raw: string) => reports.push(parsePasskeyWatchPayload(raw)),
  };
  page.window = page;
  page.top = page;
  const context = vm.createContext(page);
  Object.assign(page, {
    Proxy: vm.runInContext("Proxy", context),
    Reflect: vm.runInContext("Reflect", context),
    Promise,
  });
  vm.runInContext(
    buildPreviewDialogScript({ token: "token", intercept: false, armed: null }),
    context,
  );
  return { reports, credentials: new CredentialsContainer() };
}

const notAllowed = () =>
  Promise.reject(Object.assign(new Error("not allowed"), { name: "NotAllowedError" }));

describe("the passkey watcher", () => {
  it("reports a failed request and hands the page the same answer", async () => {
    const { reports, credentials } = makePage(notAllowed);
    await expect(credentials.get({ publicKey: {} })).rejects.toThrow("not allowed");
    expect(reports).toEqual([{ stuck: true }]);
  });

  it("leaves alone requests the user did not ask for, and other outcomes", async () => {
    const failing = makePage(notAllowed);
    for (const options of [
      { publicKey: {}, mediation: "conditional" },
      { publicKey: {}, mediation: "silent" },
      { publicKey: {}, uiMode: "immediate" },
      { password: true },
      undefined,
    ]) {
      await failing.credentials.get(options).catch(() => undefined);
    }
    expect(failing.reports).toEqual([]);

    const working = makePage(async () => "credential");
    expect(await working.credentials.get({ publicKey: {} })).toBe("credential");
    expect(working.reports).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "reports an unanswered request, then takes it back when it goes through",
    async () => {
      vi.useFakeTimers();
      try {
        let answer = (_value: string) => {};
        const { reports, credentials } = makePage(
          () => new Promise<string>((resolve) => (answer = resolve)),
        );
        const request = credentials.get({ publicKey: {} });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reports).toEqual([{ stuck: true }]);
        answer("credential");
        await request;
        await vi.advanceTimersByTimeAsync(0);
        expect(reports).toEqual([{ stuck: true }, { stuck: false }]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

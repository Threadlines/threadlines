import { EnvironmentId, type EnvironmentApi } from "@threadlines/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import ChatMarkdown from "../components/ChatMarkdown";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";

afterEach(() => {
  __resetEnvironmentApiOverridesForTests();
});

it("shares a failed listing across streaming links and remounted messages", async () => {
  const environmentId = EnvironmentId.make("markdown-stream");
  const browse = vi.fn().mockRejectedValue(new Error("missing directory"));
  __setEnvironmentApiOverrideForTests(environmentId, {
    filesystem: { browse },
  } as unknown as EnvironmentApi);
  const message = (text: string, key: string) => (
    <ChatMarkdown key={key} text={text} cwd="/repo" environmentId={environmentId} isStreaming />
  );
  const first = "[first](file:///repo/missing/a.txt)";
  const next = "[next](file:///repo/missing/b.txt)";
  const screen = await render(message(first, "one"));
  try {
    await vi.waitFor(() =>
      expect(browse).toHaveBeenCalledWith({
        cwd: "/repo",
        partialPath: "/repo/missing/",
      }),
    );
    await screen.rerender(message(`${first} and ${next}`, "one"));
    await screen.rerender(message(next, "two"));
    expect(browse).toHaveBeenCalledTimes(1);
  } finally {
    await screen.unmount();
  }
});

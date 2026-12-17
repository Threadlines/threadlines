import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type PullRequestLookupInput,
} from "@threadlines/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";
import { usePullRequestLookups } from "./pullRequestLookups";

it("drops queued branch reads once the open list covers their threads", async () => {
  const environmentId = EnvironmentId.make("lookup-browser");
  const projectId = ProjectId.make("lookup-project");
  const client = new QueryClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lookup = vi.fn(async (input: PullRequestLookupInput) => {
    await gate;
    return {
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    };
  });
  __setEnvironmentApiOverrideForTests(environmentId, {
    pullRequests: { lookup },
  } as unknown as EnvironmentApi);
  const requests = Array.from({ length: 6 }, (_, i) => ({
    key: "thread-" + i,
    environmentId,
    projectId,
    repository: "owner/repo" + i,
    host: "github.com",
    item: { branch: "feature" },
  }));
  function Threads({ covered }: { covered: boolean }) {
    const answers = usePullRequestLookups(covered ? requests.filter((_, i) => i !== 4) : requests);
    return <div>{answers.size}</div>;
  }
  const view = (covered: boolean) => (
    <QueryClientProvider client={client}>
      <Threads covered={covered} />
    </QueryClientProvider>
  );
  const screen = await render(view(false));
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(4));
    await screen.rerender(view(true));
    release();
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(lookup.mock.calls.map(([input]) => input.repository)).toEqual([
      "owner/repo0",
      "owner/repo1",
      "owner/repo2",
      "owner/repo3",
      "owner/repo5",
    ]);
  } finally {
    release();
    await screen.unmount();
    client.clear();
    __resetEnvironmentApiOverridesForTests();
  }
});

import { EnvironmentId } from "@threadlines/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { resetIssueTabsForTests, useIssueTabsStore } from "../components/issues/issueTabsStore";
import { evictIssueQueriesForEnvironment, issueQueryKeys } from "./issuesReactQuery";
import {
  __resetIssuesUnreadStoreForTests,
  useIssuesUnreadStore,
  workspaceIssueContainerKey,
} from "./issuesUnreadStore";

afterEach(() => {
  resetIssueTabsForTests();
  __resetIssuesUnreadStoreForTests();
});

describe("evictIssueQueriesForEnvironment", () => {
  it("evicts cached issue queries and open tabs for the target environment only", () => {
    const queryClient = new QueryClient();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");

    const keyA = issueQueryKeys.list(envA, { scope: "maintained", state: "open" });
    const keyB = issueQueryKeys.list(envB, { scope: "maintained", state: "open" });
    queryClient.setQueryData(keyA, {
      entries: [],
      containers: [],
      hosts: [],
      nextCursor: null,
      hasMore: false,
      errors: [],
    });
    queryClient.setQueryData(keyB, {
      entries: [],
      containers: [],
      hosts: [],
      nextCursor: null,
      hasMore: false,
      errors: [],
    });

    useIssueTabsStore.getState().open({
      environmentId: envA,
      provider: "github",
      host: "github.com",
      container: "private/repo",
      number: 1,
    });
    useIssueTabsStore.getState().open({
      environmentId: envB,
      provider: "gitlab",
      host: "gitlab.com",
      container: "other/repo",
      number: 2,
    });

    useIssuesUnreadStore.getState().observeWorkspaceActivity(
      new Map([
        [
          workspaceIssueContainerKey(envA, {
            provider: "github",
            host: "github.com",
            container: "private/repo",
          }),
          { floorAt: "", entries: [{ number: 1, updatedAt: "2026-12-07T10:00:00Z" }] },
        ],
        [
          workspaceIssueContainerKey(envB, {
            provider: "gitlab",
            host: "gitlab.com",
            container: "other/repo",
          }),
          { floorAt: "", entries: [{ number: 2, updatedAt: "2026-12-07T11:00:00Z" }] },
        ],
      ]),
      { markAllSeen: true },
    );

    evictIssueQueriesForEnvironment(queryClient, envA);

    expect(queryClient.getQueryData(keyA)).toBeUndefined();
    expect(queryClient.getQueryData(keyB)).toBeDefined();
    expect(useIssueTabsStore.getState().tabs.map((tab) => tab.environmentId)).toEqual([envB]);
    expect(Object.keys(useIssuesUnreadStore.getState().seenByKey)).toEqual([
      workspaceIssueContainerKey(envB, {
        provider: "gitlab",
        host: "gitlab.com",
        container: "other/repo",
      }),
    ]);
  });
});

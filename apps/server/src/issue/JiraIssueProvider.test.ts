import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { JiraApi, type JiraApiShape } from "./JiraApi.ts";
import * as JiraIssueProvider from "./JiraIssueProvider.ts";

function makeMockJiraLayer(overrides: Partial<JiraApiShape>) {
  const mockApi: JiraApiShape = {
    listConfiguredSites: Effect.succeed([]),
    getStatus: Effect.succeed({ sites: [] }),
    probeSite: () =>
      Effect.succeed({
        accountId: "557058:viewer",
        displayName: "Jane Doe",
        emailAddress: "jane@acme.com",
      }),
    saveCredentials: vi.fn(),
    clearCredentials: vi.fn(),
    request: vi.fn(),
    ...overrides,
  };
  return Layer.succeed(JiraApi, mockApi);
}

describe("JiraIssueProvider", () => {
  it("builds bounded, escaped JQL for scopes, key searches, labels, and unassigned filters", () => {
    const maintainedJql = JiraIssueProvider.buildJiraSearchJql({
      cwd: "/tmp",
      host: "acme.atlassian.net",
      scope: "maintained",
      state: "open",
      query: "ENG-42",
      labels: ['urgent"bug'],
      assignee: "none",
      sort: "updated",
      limit: 50,
      maintainedContainers: [
        {
          provider: "jira",
          host: "acme.atlassian.net",
          container: "ENG",
          label: "ENG · Engineering",
          openIssueCount: null,
          viewerWriteAccess: "allowed",
          repositories: [],
        },
      ],
    });
    expect(maintainedJql).toContain("statusCategory != Done");
    expect(maintainedJql).toContain('project in ("ENG")');
    expect(maintainedJql).toContain('(key = "ENG-42" OR text ~ "ENG-42")');
    expect(maintainedJql).toContain('labels = "urgent\\"bug"');
    expect(maintainedJql).toContain("assignee is EMPTY");
    expect(maintainedJql).toContain("ORDER BY updated DESC");

    const fallbackBounded = JiraIssueProvider.buildJiraSearchJql({
      cwd: "/tmp",
      host: "acme.atlassian.net",
      scope: "maintained",
      state: "closed",
      sort: "oldest",
      limit: 20,
      maintainedContainers: [],
    });
    expect(fallbackBounded).toContain('updated >= "-3650d"');
    expect(fallbackBounded).toContain("ORDER BY created ASC");
  });

  it.effect(
    "marks descriptions and comments with Jira attachments as bodyEditable = false and blocks destructive edits server-side",
    () =>
      Effect.gen(function* () {
        const attachmentDoc = {
          version: 1,
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Attached logs:" }],
            },
            {
              type: "mediaSingle",
              content: [{ type: "media", attrs: { id: "m1", alt: "trace.png" } }],
            },
          ],
        };
        const plainDoc = {
          version: 1,
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Plain text comment" }] }],
        };
        let putCalled = false;

        const layer = makeMockJiraLayer({
          request: (input) => {
            if (input.method === "PUT") {
              putCalled = true;
              return Effect.succeed({ status: 204, body: "" });
            }
            if (input.path.startsWith("/rest/api/3/issue/ENG-123?fields=description")) {
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({ key: "ENG-123", fields: { description: attachmentDoc } }),
              });
            }
            if (input.path.startsWith("/rest/api/3/issue/ENG-123?")) {
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  key: "ENG-123",
                  fields: {
                    summary: "Rich issue",
                    description: attachmentDoc,
                    status: { name: "Open", statusCategory: { key: "new" } },
                    created: "2026-12-01T00:00:00Z",
                    updated: "2026-12-02T00:00:00Z",
                  },
                }),
              });
            }
            if (input.path.startsWith("/rest/api/3/issue/ENG-123/comment/c1")) {
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({ id: "c1", body: attachmentDoc }),
              });
            }
            if (input.path.startsWith("/rest/api/3/issue/ENG-123/comment?")) {
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  startAt: 0,
                  maxResults: 50,
                  total: 2,
                  comments: [
                    { id: "c1", body: attachmentDoc, created: "2026-12-02T00:00:00Z" },
                    { id: "c2", body: plainDoc, created: "2026-12-03T00:00:00Z" },
                  ],
                }),
              });
            }
            return Effect.succeed({ status: 200, body: JSON.stringify({ permissions: {} }) });
          },
        });

        const provider = yield* JiraIssueProvider.make().pipe(Effect.provide(layer));
        const detail = yield* provider.getIssue({
          cwd: "/tmp",
          host: "acme.atlassian.net",
          container: "ENG",
          number: 123,
        });

        expect(detail.bodyEditable).toBe(false);
        expect(detail.body).toContain("*[Attachment: trace.png]*");
        expect(detail.comments[0]?.bodyEditable).toBe(false);
        expect(detail.comments[1]?.bodyEditable).toBe(true);

        // Attempting to overwrite description fails with unsupported and never calls PUT.
        const bodyUpdate = yield* provider
          .updateIssue({
            cwd: "/tmp",
            host: "acme.atlassian.net",
            container: "ENG",
            number: 123,
            body: "Overwritten text",
          })
          .pipe(Effect.result);
        expect(bodyUpdate._tag).toBe("Failure");
        expect(putCalled).toBe(false);

        // Attempting to overwrite rich comment also fails and never calls PUT.
        const commentUpdate = yield* provider
          .updateComment({
            cwd: "/tmp",
            host: "acme.atlassian.net",
            container: "ENG",
            number: 123,
            commentId: "c1",
            body: "Overwritten comment",
          })
          .pipe(Effect.result);
        expect(commentUpdate._tag).toBe("Failure");
        expect(putCalled).toBe(false);

        // Title-only edit still succeeds without touching the description!
        yield* provider.updateIssue({
          cwd: "/tmp",
          host: "acme.atlassian.net",
          container: "ENG",
          number: 123,
          title: "Updated title",
        });
        expect(putCalled).toBe(true);
      }),
  );
});

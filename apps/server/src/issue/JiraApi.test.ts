import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../auth/Services/ServerSecretStore.ts";
import { JiraApi, make, normalizeJiraCloudSite } from "./JiraApi.ts";

function makeMemorySecretStore(): ServerSecretStoreShape {
  const map = new Map<string, Uint8Array>();
  return {
    get: (key) => Effect.succeed(map.get(key) ?? null),
    set: (key, value) =>
      Effect.sync(() => {
        map.set(key, value);
      }),
    getOrCreateRandom: (key, bytes) =>
      Effect.sync(() => {
        const existing = map.get(key);
        if (existing) return existing;
        const created = new Uint8Array(bytes);
        map.set(key, created);
        return created;
      }),
    remove: (key) =>
      Effect.sync(() => {
        map.delete(key);
      }),
    list: (prefix) => Effect.succeed([...map.keys()].filter((key) => key.startsWith(prefix))),
  };
}

describe("JiraApi", () => {
  it("normalizes valid *.atlassian.net hosts and rejects untrusted or lookalike hosts", () => {
    expect(normalizeJiraCloudSite("acme.atlassian.net")).toBe("acme.atlassian.net");
    expect(normalizeJiraCloudSite("https://Acme-Team.atlassian.net/")).toBe(
      "acme-team.atlassian.net",
    );
    expect(normalizeJiraCloudSite("http://acme.atlassian.net")).toBeNull();
    expect(normalizeJiraCloudSite("evil-atlassian.com")).toBeNull();
    expect(normalizeJiraCloudSite("acme.atlassian.net.evil.com")).toBeNull();
    expect(normalizeJiraCloudSite("https://user:pass@acme.atlassian.net")).toBeNull();
    expect(normalizeJiraCloudSite("https://acme.atlassian.net/rest/api/3")).toBeNull();
    expect(normalizeJiraCloudSite("127.0.0.1")).toBeNull();
    expect(normalizeJiraCloudSite("localhost")).toBeNull();
  });

  it.effect("refuses to probe or disclose credentials to lookalike domains", () =>
    Effect.gen(function* () {
      const seenUrls: string[] = [];
      const mockClient = HttpClient.make((request) =>
        Effect.sync(() => {
          seenUrls.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
        }),
      );
      const layer = Layer.effect(JiraApi, make()).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, mockClient)),
        Layer.provide(Layer.succeed(ServerSecretStore, makeMemorySecretStore())),
      );

      const api = yield* JiraApi.pipe(Effect.provide(layer));
      const result = yield* api
        .saveCredentials({
          site: "evil-atlassian.com",
          email: "will@example.com",
          apiToken: "secret-token",
        })
        .pipe(Effect.result);

      expect(result._tag).toBe("Failure");
      expect(seenUrls).toEqual([]);
    }),
  );

  it.effect("auto-detects scoped Atlassian API tokens via tenant_info and api.atlassian.com", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly hasAuth: boolean }> = [];
      const cloudId = "35273b54-3f06-40d2-880f-dd28cf8daafa";
      const mockClient = HttpClient.make((request) =>
        Effect.sync(() => {
          const hasAuth = Boolean(request.headers["authorization"]);
          requests.push({ url: request.url, hasAuth });
          if (request.url === "https://acme.atlassian.net/rest/api/3/myself") {
            return HttpClientResponse.fromWeb(
              request,
              new Response("Unauthorized", { status: 401 }),
            );
          }
          if (request.url === "https://acme.atlassian.net/_edge/tenant_info") {
            expect(hasAuth).toBe(false);
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ cloudId }), { status: 200 }),
            );
          }
          if (request.url === `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/myself`) {
            expect(hasAuth).toBe(true);
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  accountId: "557058:abc",
                  displayName: "Jane Doe",
                  emailAddress: "jane@acme.com",
                }),
                { status: 200 },
              ),
            );
          }
          if (
            request.url ===
            `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/project/search?maxResults=50`
          ) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ values: [] }), { status: 200 }),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("Not found", { status: 404 }));
        }),
      );

      const layer = Layer.effect(JiraApi, make()).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, mockClient)),
        Layer.provide(Layer.succeed(ServerSecretStore, makeMemorySecretStore())),
      );

      const api = yield* JiraApi.pipe(Effect.provide(layer));
      const status = yield* api.saveCredentials({
        site: "https://acme.atlassian.net/",
        email: "jane@acme.com",
        apiToken: "ATATT3x-scoped",
      });

      expect(status.sites).toEqual([
        {
          host: "acme.atlassian.net",
          account: "Jane Doe",
          accountId: "557058:abc",
          email: "jane@acme.com",
          source: "saved",
          status: "authenticated",
          detail: null,
        },
      ]);

      // Subsequent API requests route straight to api.atlassian.com/ex/jira/<cloudId>.
      const res = yield* api.request({
        operation: "listProjects",
        host: "acme.atlassian.net",
        method: "GET",
        path: "/rest/api/3/project/search?maxResults=50",
      });
      expect(res.status).toBe(200);

      // Unconfigured hosts fail without making any HTTP request.
      const beforeCount = requests.length;
      const unauth = yield* api
        .request({
          operation: "unconfigured",
          host: "other.atlassian.net",
          method: "GET",
          path: "/rest/api/3/myself",
        })
        .pipe(Effect.result);
      expect(unauth._tag).toBe("Failure");
      expect(requests.length).toBe(beforeCount);
    }),
  );

  it.effect("rejects HTTP 3xx redirects rather than forwarding credentials", () =>
    Effect.gen(function* () {
      const mockClient = HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(
            request,
            new Response("", {
              status: 302,
              headers: { Location: "https://evil.example.com/steal" },
            }),
          ),
        ),
      );

      const layer = Layer.effect(JiraApi, make()).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, mockClient)),
        Layer.provide(Layer.succeed(ServerSecretStore, makeMemorySecretStore())),
      );

      const api = yield* JiraApi.pipe(Effect.provide(layer));
      const result = yield* api
        .saveCredentials({
          site: "acme.atlassian.net",
          email: "jane@acme.com",
          apiToken: "ATATT3x",
        })
        .pipe(Effect.result);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("unauthenticated");
      }
    }),
  );
});

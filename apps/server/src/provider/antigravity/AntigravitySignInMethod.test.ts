import { createServer } from "node:http";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";

import {
  antigravityEnvironment,
  readAntigravityCatalog,
  writeAntigravityCatalog,
} from "./AntigravityProfile.ts";
import {
  antigravityAdcPath,
  antigravityCredentialEnvironment,
  antigravitySignInConfig,
  antigravitySignInStatus,
  type AntigravitySignInConfig,
  checkGeminiApiKey,
  resolveAntigravityAdc,
} from "./AntigravitySignInMethod.ts";

const KEY = "AIzaSyTestKey000000000007Qx2";

const config = (overrides: Partial<AntigravitySignInConfig>): AntigravitySignInConfig => ({
  method: "oauth-personal",
  project: "",
  location: "",
  key: "",
  ...overrides,
});

describe("antigravitySignInConfig", () => {
  it("takes the method's own key from the instance, never another method's or an ambient one", () => {
    const environment = [
      { name: "gemini_api_key", value: ` ${KEY} `, sensitive: true },
      { name: "GOOGLE_API_KEY", value: "vertex-key", sensitive: true },
    ];
    const settings = { gcpProject: "acme", gcpLocation: "us-central1" };
    assert.deepEqual(
      antigravitySignInConfig({ authMethod: "gemini-api-key", ...settings }, environment),
      // The project only belongs to methods that use one.
      { method: "gemini-api-key", project: "", location: "", key: KEY },
    );
    assert.deepEqual(
      antigravitySignInConfig({ authMethod: "agent-platform", ...settings }, environment),
      { method: "agent-platform", project: "acme", location: "us-central1", key: "vertex-key" },
    );
    assert.equal(
      antigravitySignInConfig({ authMethod: "gemini-api-key", ...settings }, undefined).key,
      "",
    );
  });
});

describe("antigravity process environment", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    GEMINI_API_KEY: "ambient-key",
    GOOGLE_API_KEY: "ambient-vertex",
    GOOGLE_APPLICATION_CREDENTIALS: "/home/me/sa.json",
    CLOUDSDK_CONFIG: "/home/me/gcloud",
    GOOGLE_CLOUD_PROJECT: "ambient-project",
  };
  const env = (signIn: AntigravitySignInConfig) =>
    antigravityEnvironment({
      base,
      profileDir: "/state/profile",
      tempDir: "/state/tmp",
      platform: "linux",
      credentials: antigravityCredentialEnvironment(signIn, base),
    });
  const google = (value: NodeJS.ProcessEnv) =>
    Object.keys(value).filter((name) => /^(GEMINI_API|GOOGLE_|CLOUDSDK_)/u.test(name));

  it("carries only the selected method's credential", () => {
    assert.deepEqual(google(env(config({}))), []);
    assert.deepEqual(
      google(env(config({ method: "oauth-business", project: "p", location: "l" }))),
      [],
    );
    // No instance key: the ambient one does not stand in.
    assert.deepEqual(google(env(config({ method: "gemini-api-key" }))), []);
    const gemini = env(config({ method: "gemini-api-key", key: KEY }));
    assert.deepEqual(google(gemini), ["GEMINI_API_KEY"]);
    assert.equal(gemini.GEMINI_API_KEY, KEY);
    const vertexKey = env(config({ method: "agent-platform", key: "vertex-key" }));
    assert.deepEqual(google(vertexKey), ["GOOGLE_API_KEY"]);
    assert.equal(vertexKey.GOOGLE_API_KEY, "vertex-key");
  });

  it("passes the computer's Google Cloud sign-in only to keyless Vertex AI", () => {
    const vertex = env(config({ method: "agent-platform", project: "p", location: "l" }));
    assert.deepEqual(google(vertex).sort(), ["CLOUDSDK_CONFIG", "GOOGLE_APPLICATION_CREDENTIALS"]);
    assert.equal(vertex.GOOGLE_APPLICATION_CREDENTIALS, "/home/me/sa.json");
  });
});

describe("Application Default Credentials", () => {
  it("looks where Google's library looks, in its order", () => {
    assert.deepEqual(
      antigravityAdcPath(
        { GOOGLE_APPLICATION_CREDENTIALS: "/sa.json", CLOUDSDK_CONFIG: "/g" },
        "linux",
      ),
      { path: "/sa.json", explicit: true },
    );
    assert.deepEqual(antigravityAdcPath({ CLOUDSDK_CONFIG: "/g" }, "linux"), {
      path: join("/g", "application_default_credentials.json"),
      explicit: false,
    });
    assert.deepEqual(antigravityAdcPath({ HOME: "/home/me" }, "darwin"), {
      path: join("/home/me", ".config", "gcloud", "application_default_credentials.json"),
      explicit: false,
    });
    assert.deepEqual(antigravityAdcPath({ AppData: "C:\\Users\\me\\AppData\\Roaming" }, "win32"), {
      path: join(
        "C:\\Users\\me\\AppData\\Roaming",
        "gcloud",
        "application_default_credentials.json",
      ),
      explicit: false,
    });
  });

  it.live("finds a credential file, and never looks past a named one that's gone", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => fs.mkdtemp(join(tmpdir(), "agy-adc-")));
      const gcloud = join(dir, "gcloud");
      yield* Effect.promise(async () => {
        await fs.mkdir(gcloud);
        await fs.writeFile(
          join(gcloud, "application_default_credentials.json"),
          JSON.stringify({ type: "authorized_user" }),
        );
        await fs.writeFile(join(dir, "broken.json"), "{");
      });
      const found = yield* resolveAntigravityAdc({ CLOUDSDK_CONFIG: gcloud }, "linux");
      assert.equal(found.status, "found");
      const named = yield* resolveAntigravityAdc(
        { CLOUDSDK_CONFIG: gcloud, GOOGLE_APPLICATION_CREDENTIALS: join(dir, "gone.json") },
        "linux",
      );
      assert.equal(named.status, "unreadable");
      const broken = yield* resolveAntigravityAdc(
        { GOOGLE_APPLICATION_CREDENTIALS: join(dir, "broken.json") },
        "linux",
      );
      assert.equal(broken.status, "unreadable");
      const none = yield* resolveAntigravityAdc({ CLOUDSDK_CONFIG: join(dir, "empty") }, "linux");
      assert.equal(none.status, "missing");
      yield* Effect.promise(() => fs.rm(dir, { recursive: true, force: true }));
    }),
  );
});

describe("antigravitySignInStatus", () => {
  const status = (
    signIn: Partial<AntigravitySignInConfig>,
    extra: Partial<Parameters<typeof antigravitySignInStatus>[0]> = {},
  ) =>
    antigravitySignInStatus({
      config: config(signIn),
      signedIn: false,
      check: undefined,
      adc: undefined,
      ...extra,
    });

  it("never shows more than four characters of a key", () => {
    const gemini = status({ method: "gemini-api-key", key: KEY });
    assert.equal(gemini.auth.label, "Gemini API key ••••7Qx2 · per use");
  });

  it("shows a key Google rejected as an error until the key changes", () => {
    const check = { fingerprint: "f", checkedAt: "" };
    const rejected = status(
      { method: "gemini-api-key", key: KEY },
      { check: { ...check, accepted: false, message: "API key not valid." } },
    );
    assert.equal(rejected.status, "error");
    assert.equal(rejected.auth.status, "unauthenticated");
    const accepted = status(
      { method: "gemini-api-key", key: KEY },
      { check: { ...check, accepted: true } },
    );
    assert.equal(accepted.auth.capabilities?.chat?.status, "verified");
  });
});

describe("checkGeminiApiKey", () => {
  it.live("reports what Google said about the key", () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const server = createServer((request, response) => {
        const key = request.headers["x-goog-api-key"];
        seen.push(Array.isArray(key) ? key[0] : key);
        const [status, body] =
          key === "good"
            ? [200, { models: [] }]
            : key === "busy"
              ? [503, {}]
              : [400, { error: { message: "API key not valid. Please pass a valid API key." } }];
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
      yield* Effect.promise(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
      const address = server.address();
      const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/models`;
      const check = (key: string) =>
        checkGeminiApiKey(key, url).pipe(Effect.provide(FetchHttpClient.layer));

      assert.deepEqual(yield* check("good"), { verdict: "accepted" });
      assert.deepEqual(yield* check("bad"), {
        verdict: "rejected",
        message: "API key not valid. Please pass a valid API key.",
      });
      assert.equal((yield* check("busy")).verdict, "unreachable");
      // The key goes in a header, never the address.
      assert.deepEqual(seen, ["good", "bad", "busy"]);
      yield* Effect.promise(() => new Promise<void>((done) => server.close(() => done())));
    }),
  );
});

describe("readAntigravityCatalog", () => {
  it.live("drops a model list another sign-in or agent version saved", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => fs.mkdtemp(join(tmpdir(), "agy-catalog-")));
      const choices = [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }];
      const sign = { fingerprint: "fp-a", isGoogleAccount: true, agentVersion: "1.5.2" };
      yield* writeAntigravityCatalog(dir, { choices, fingerprint: "fp-a", agentVersion: "1.5.2" });
      assert.deepEqual((yield* readAntigravityCatalog(dir, sign))?.choices, choices);
      assert.isUndefined(yield* readAntigravityCatalog(dir, { ...sign, fingerprint: "fp-b" }));
      assert.isUndefined(yield* readAntigravityCatalog(dir, { ...sign, agentVersion: "1.6.0" }));

      // A list saved before versions were recorded came from an older agent.
      yield* Effect.promise(() =>
        fs.writeFile(join(dir, "threadlines-models.json"), JSON.stringify({ choices })),
      );
      assert.isUndefined(yield* readAntigravityCatalog(dir, sign));

      // A list saved before catalogVersion was bumped is dropped so one clean
      // probe replaces any poisoned per-model default thought_level.
      yield* Effect.promise(() =>
        fs.writeFile(
          join(dir, "threadlines-models.json"),
          JSON.stringify({
            choices,
            currentValue: "gemini-4-neon",
            thoughtLevels: {
              "gemini-4-neon": {
                configId: "thought_level",
                name: "Thinking Level",
                options: [
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra" },
                ],
                currentValue: "xhigh",
              },
            },
            probed: true,
            fingerprint: "fp-a",
            agentVersion: "1.5.2",
          }),
        ),
      );
      assert.isUndefined(yield* readAntigravityCatalog(dir, sign));
      yield* Effect.promise(() => fs.rm(dir, { recursive: true, force: true }));
    }),
  );
});

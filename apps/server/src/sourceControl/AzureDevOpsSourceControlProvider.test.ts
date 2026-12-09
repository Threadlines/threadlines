import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../auth/Services/ServerSecretStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsAuth from "./AzureDevOpsAuth.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";

function makeProvider(azure: Partial<AzureDevOpsCli.AzureDevOpsCliShape>) {
  return AzureDevOpsSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(AzureDevOpsCli.AzureDevOpsCli)(azure)),
  );
}

it.effect("maps Azure DevOps PR summaries into provider-neutral change requests", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getPullRequest: () =>
        Effect.succeed({
          number: 42,
          title: "Add Azure provider",
          url: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
          baseRefName: "main",
          headRefName: "feature/source-control",
          state: "open",
          updatedAt: Option.none(),
          isCrossRepository: false,
          autoMergeEnabled: true,
        }),
    });

    const changeRequest = yield* provider.getChangeRequest({
      cwd: "/repo",
      reference: "42",
    });

    assert.deepStrictEqual(changeRequest, {
      provider: "azure-devops",
      number: 42,
      title: "Add Azure provider",
      url: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
      baseRefName: "main",
      headRefName: "feature/source-control",
      state: "open",
      updatedAt: Option.none(),
      isCrossRepository: false,
      autoMergeEnabled: true,
    });
  }),
);

it.effect("creates Azure DevOps PRs through provider-neutral input names", () =>
  Effect.gen(function* () {
    let createInput: Parameters<AzureDevOpsCli.AzureDevOpsCliShape["createPullRequest"]>[0] | null =
      null;
    const provider = yield* makeProvider({
      createPullRequest: (input) => {
        createInput = input;
        return Effect.void;
      },
    });

    yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: "feature/provider",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });

    assert.deepStrictEqual(createInput, {
      cwd: "/repo",
      baseBranch: "main",
      headSelector: "feature/provider",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });
  }),
);

it.effect(
  "reports tracked PAT orgs as unknown when Entra is also signed in, and verifies isolated PATs when Entra is absent",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const storedBytes = encoder.encode(
        JSON.stringify({
          version: 1,
          organizations: [{ organization: "contoso", account: "Alice Dev" }],
        }),
      );
      const store: ServerSecretStoreShape = {
        get: (name) =>
          Effect.succeed(
            name === AzureDevOpsAuth.AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY ? storedBytes : null,
          ),
        set: () => Effect.void,
        getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
        remove: () => Effect.void,
        list: () => Effect.succeed([]),
      };

      const spec = yield* AzureDevOpsSourceControlProvider.makeDiscovery({
        environment: () => ({}),
      }).pipe(
        Effect.provideService(ServerSecretStore, store),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 })),
            ),
          ),
        ),
      );

      const makeMockProcess = (input: {
        readonly entraSignedIn: boolean;
        readonly patValid: boolean;
      }) =>
        VcsProcess.VcsProcess.of({
          run: (cmd) => {
            if (cmd.args[0] === "--version") {
              return Effect.succeed({
                stdout: "azure-cli 2.68.0\n",
                stderr: "",
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (cmd.args[0] === "extension") {
              return Effect.succeed({
                stdout: "azure-devops\n",
                stderr: "",
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (cmd.args[0] === "account" && cmd.args[1] === "list") {
              return Effect.succeed({
                stdout: input.entraSignedIn
                  ? JSON.stringify([{ name: "alice@contoso.com", isDefault: true }])
                  : "[]",
                stderr: "",
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (cmd.args[0] === "account" && cmd.args[1] === "show") {
              return Effect.succeed({
                stdout: input.entraSignedIn ? "alice@contoso.com\n" : "",
                stderr: input.entraSignedIn ? "" : "Please run 'az login' to setup account.\n",
                exitCode: ChildProcessSpawner.ExitCode(input.entraSignedIn ? 0 : 1),
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            if (cmd.args[0] === "devops" && cmd.args[1] === "invoke") {
              // Keyring lookup requires AZURE_DEVOPS_EXT_PAT to be absent from env, not "".
              assert.isFalse("AZURE_DEVOPS_EXT_PAT" in (cmd.env ?? {}));
              return Effect.succeed({
                stdout: input.patValid
                  ? JSON.stringify({
                      authenticatedUser: {
                        id: "11111111-2222-3333-4444-555555555555",
                        providerDisplayName: "Alice Dev",
                      },
                    })
                  : JSON.stringify({
                      authenticatedUser: {
                        id: AzureDevOpsAuth.AZURE_DEVOPS_ANONYMOUS_USER_ID,
                        providerDisplayName: "Anonymous",
                      },
                    }),
                stderr: "",
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            }
            return Effect.succeed({
              stdout: "",
              stderr: "",
              exitCode: ChildProcessSpawner.ExitCode(1),
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          },
        });

      // With Entra active, tracked PAT org stays `unknown` (never falsely verified via Entra fallback).
      const withEntra = yield* SourceControlProviderDiscovery.probeSourceControlProvider({
        spec,
        process: makeMockProcess({ entraSignedIn: true, patValid: true }),
        cwd: "/repo",
        commandAvailable: () => true,
      });
      assert.strictEqual(withEntra.auth.status, "authenticated");
      assert.strictEqual(withEntra.auth.accounts?.length, 2);
      assert.strictEqual(withEntra.auth.accounts?.[0]?.azureAuthMode, "entra");
      assert.strictEqual(withEntra.auth.accounts?.[0]?.status, "authenticated");
      assert.strictEqual(withEntra.auth.accounts?.[1]?.organization, "contoso");
      assert.strictEqual(withEntra.auth.accounts?.[1]?.status, "unknown");

      // Without Entra, an anonymous 200 marks the tracked PAT org `unauthenticated`.
      const patExpired = yield* SourceControlProviderDiscovery.probeSourceControlProvider({
        spec,
        process: makeMockProcess({ entraSignedIn: false, patValid: false }),
        cwd: "/repo",
        commandAvailable: () => true,
      });
      assert.strictEqual(patExpired.auth.status, "unauthenticated");
      assert.strictEqual(patExpired.auth.accounts?.[0]?.organization, "contoso");
      assert.strictEqual(patExpired.auth.accounts?.[0]?.status, "unauthenticated");

      // Without Entra, a verified non-anonymous PAT org reports `authenticated` with bare host `dev.azure.com`.
      const patValid = yield* SourceControlProviderDiscovery.probeSourceControlProvider({
        spec,
        process: makeMockProcess({ entraSignedIn: false, patValid: true }),
        cwd: "/repo",
        commandAvailable: () => true,
      });
      assert.strictEqual(patValid.auth.status, "authenticated");
      assert.strictEqual(patValid.auth.accounts?.[0]?.host, "dev.azure.com");
      assert.strictEqual(patValid.auth.accounts?.[0]?.organization, "contoso");
      assert.strictEqual(patValid.auth.accounts?.[0]?.status, "authenticated");
    }),
);

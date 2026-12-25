import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AzureDevOpsCiProvider from "./AzureDevOpsCiProvider.ts";
import * as BitbucketCiProvider from "./BitbucketCiProvider.ts";
import { CiProviderRegistry, fromProviders } from "./CiProvider.ts";
import * as GiteaCiProvider from "./GiteaCiProvider.ts";
import * as GitHubCiProvider from "./GitHubCiProvider.ts";
import * as GitLabCiProvider from "./GitLabCiProvider.ts";

/** The hosts whose CI this build reads. A project on any other host is left off the page. */
export const make = Effect.map(
  Effect.all(
    [
      GitHubCiProvider.make(),
      GitLabCiProvider.make(),
      AzureDevOpsCiProvider.make(),
      BitbucketCiProvider.make(),
      GiteaCiProvider.make(),
    ],
    { concurrency: 1 },
  ),
  (providers) => fromProviders(providers),
);

export const layer = Layer.effect(CiProviderRegistry, make);

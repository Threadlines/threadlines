import type { RepositoryIdentity } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface RepositoryIdentityResolverShape {
  readonly resolve: (cwd: string) => Effect.Effect<RepositoryIdentity | null>;
  /** Drop cached auth-host inventory and derived repository identities after host auth changes. */
  readonly invalidateAuthCache?: Effect.Effect<void>;
}

export class RepositoryIdentityResolver extends Context.Service<
  RepositoryIdentityResolver,
  RepositoryIdentityResolverShape
>()("threadlines/project/Services/RepositoryIdentityResolver") {}

import { memo, type ReactNode, useMemo } from "react";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@threadlines/contracts";
import { BotIcon } from "lucide-react";

import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { useEnvironmentProviders } from "../../hooks/useEnvironmentProviders";
import {
  getProviderInstanceEntry,
  type ProviderAccountIdentity,
  providerAccountMark,
} from "../../providerInstances";
import { useServerProviders } from "../../rpc/serverState";
import type { SubagentProviderRef } from "./agentsPanel.logic";
import {
  PROVIDER_ICON_BY_PROVIDER,
  providerIconMaskImage,
  resolveProviderGlyph,
} from "./providerIconUtils";
import { cn } from "~/lib/utils";

/**
 * The provider snapshots a glyph looks in. Given its computer, that
 * computer's alone, so an instance id another computer uses for a different
 * agent never lends it the wrong icon. Without one, every snapshot the app
 * holds: this computer's first, then each connected computer's, so a thread
 * that lives on another computer still finds its agent's icon.
 */
function useKnownServerProviders(
  environmentId: EnvironmentId | null | undefined,
): ReadonlyArray<ServerProvider> {
  const local = useServerProviders();
  const savedEnvironments = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const providersOn = useEnvironmentProviders();
  return useMemo(() => {
    if (environmentId) return providersOn(environmentId);
    const remote = Object.values(savedEnvironments).flatMap(
      (environment) => environment.serverConfig?.providers ?? [],
    );
    return remote.length === 0 ? local : [...local, ...remote];
  }, [environmentId, local, providersOn, savedEnvironments]);
}

/**
 * A provider's logo, sized and coloured by `className` like any icon. It says
 * which agent, not which account: `ProviderInstanceIcon` says both. Pass the
 * `instanceId` wherever one is known: an instance with an icon of its own (a
 * community agent) is drawn with it. `driverKind` alone is enough for a
 * built-in provider, and is all there is where no instance exists yet (pass
 * a null `instanceId` there).
 *
 * A registry icon is third-party SVG. It is drawn as a CSS mask over the text
 * colour, the way the built-in glyphs take theirs, and never inserted as
 * markup.
 */
export const ProviderGlyph = memo(function ProviderGlyph(props: {
  instanceId: ProviderInstanceId | null | undefined;
  /** A driver kind, or a raw driver label off the wire. */
  driverKind: string | null | undefined;
  /**
   * The computer the instance runs on, where the caller knows it: the
   * instance is looked up there only. Instance ids are per computer.
   */
  environmentId?: EnvironmentId | null | undefined;
  /**
   * A registry icon to draw when there is no instance to read it from: an
   * agent in the community list that isn't installed yet.
   */
  iconSvg?: string | null | undefined;
  className?: string | undefined;
  /** Drawn instead of the generic glyph when the provider has no mark of its own. */
  fallback?: ReactNode;
}) {
  const providers = useKnownServerProviders(props.environmentId);
  const glyph = useMemo(
    () =>
      resolveProviderGlyph({
        instanceId: props.instanceId,
        driver: props.driverKind,
        providers,
      }),
    [props.driverKind, props.instanceId, providers],
  );
  const svg = glyph.kind === "svg" ? glyph.svg : (props.iconSvg ?? null);
  const maskImage = useMemo(() => providerIconMaskImage(svg), [svg]);

  if (maskImage !== null) {
    return (
      <span
        aria-hidden="true"
        // `block` is what the base stylesheet gives every <svg>, so the mask
        // sits in a row exactly where a built-in glyph would.
        className={cn("block bg-current mask-contain mask-center mask-no-repeat", props.className)}
        style={{ WebkitMaskImage: maskImage, maskImage }}
      />
    );
  }
  const Icon = glyph.kind === "driver" ? PROVIDER_ICON_BY_PROVIDER[glyph.driver] : undefined;
  if (Icon) {
    return <Icon className={props.className} aria-hidden="true" />;
  }
  if (props.fallback !== undefined) {
    return props.fallback;
  }
  return <BotIcon className={props.className} aria-hidden="true" />;
});

/**
 * A spawned agent's mark: the provider recorded as running it (a Claude thread
 * can launch a Codex agent), drawn through its instance when one is known so
 * an instance with an icon of its own keeps it. An agent with nothing recorded
 * carries the thread's mark. Every surface that marks an agent draws it here.
 */
export const AgentProviderGlyph = memo(function AgentProviderGlyph(props: {
  /** From `resolveSubagentProvider`. */
  agentProvider: SubagentProviderRef | null;
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  /** Where the instance runs, when the caller knows it (ProviderGlyph). */
  environmentId?: EnvironmentId | null | undefined;
  className?: string | undefined;
}) {
  const { agentProvider } = props;
  return (
    <ProviderGlyph
      instanceId={agentProvider === null ? props.threadInstanceId : agentProvider.instanceId}
      driverKind={agentProvider === null ? props.threadDriverKind : agentProvider.driverKind}
      environmentId={props.environmentId}
      className={props.className}
    />
  );
});

/**
 * An account's icon: its agent's logo, wearing the account's mark where it has
 * one (`providerAccountMark`). Every place that shows an account draws it
 * here. A caller sizes and places the icon (`className`) and may tint the logo
 * (`iconClassName`); whether there is a mark, and how it looks, is not a
 * caller's to say, so one account can't look different on two screens.
 */
export const ProviderInstanceIcon = memo(function ProviderInstanceIcon(props: {
  account: ProviderAccountIdentity & {
    /** Null only where the instance does not exist yet (a new account's preview). */
    readonly instanceId: ProviderInstanceId | null;
  };
  /** The computer the account is on, where the caller knows it (ProviderGlyph). */
  environmentId?: EnvironmentId | null | undefined;
  /** `lg` where the icon has room around its logo: the mark is a size up. */
  size?: "sm" | "lg";
  className?: string | undefined;
  iconClassName?: string | undefined;
  /** Drawn instead of the generic glyph when the provider has no logo of its own. */
  fallback?: ReactNode;
}) {
  const { account, size = "sm" } = props;
  const mark = providerAccountMark(account);

  return (
    <span
      className={cn(
        "relative isolate inline-flex size-3.5 shrink-0 items-center justify-center",
        props.className,
      )}
    >
      <ProviderGlyph
        instanceId={account.instanceId}
        driverKind={account.driverKind}
        environmentId={props.environmentId}
        className={cn("size-full shrink-0", props.iconClassName)}
        fallback={props.fallback}
      />
      {mark ? (
        <span
          className={cn(
            // Drawn by CSS, so the letters never join the text of the row, the
            // option or the button the icon sits in.
            "pointer-events-none absolute flex items-center justify-center rounded-full border border-background font-semibold leading-none before:content-[attr(data-account-mark)]",
            size === "lg"
              ? "-right-0.5 -bottom-0.5 h-3 min-w-3 px-0.5 text-[7px] shadow-sm"
              : "right-[-0.3rem] bottom-[-0.2rem] h-2.5 min-w-2.5 text-[6px]",
            mark.color ? "text-white" : "bg-muted text-muted-foreground",
          )}
          style={mark.color ? { backgroundColor: mark.color } : undefined}
          data-account-mark={mark.letters}
          aria-hidden
        />
      ) : null}
    </span>
  );
});

/**
 * `ProviderInstanceIcon` for a surface that holds an account's id rather than
 * its entry: a thread in a list, a usage row. An account its computer no
 * longer reports, or a computer not connected, leaves the agent's logo alone.
 */
export const ProviderInstanceIconById = memo(function ProviderInstanceIconById(props: {
  instanceId: ProviderInstanceId | null | undefined;
  /** A driver kind, or a raw driver label off the wire. */
  driverKind: string | null | undefined;
  /**
   * The computer the account is on. Every computer has a "claudeAgent", so a
   * surface that lists other computers must say which one it means; null
   * looks on this computer first.
   */
  environmentId: EnvironmentId | null;
  className?: string | undefined;
  iconClassName?: string | undefined;
  /** Drawn instead of the generic glyph when the provider has no logo of its own. */
  fallback?: ReactNode;
}) {
  const { instanceId, environmentId } = props;
  const providers = useKnownServerProviders(environmentId);
  const account = useMemo(
    () => (instanceId ? getProviderInstanceEntry(providers, instanceId) : undefined),
    [instanceId, providers],
  );
  if (account) {
    return (
      <ProviderInstanceIcon
        account={account}
        environmentId={environmentId}
        className={props.className}
        iconClassName={props.iconClassName}
        fallback={props.fallback}
      />
    );
  }
  return (
    <ProviderGlyph
      instanceId={instanceId}
      driverKind={props.driverKind}
      environmentId={environmentId}
      className={cn("size-3.5 shrink-0", props.className, props.iconClassName)}
      fallback={props.fallback}
    />
  );
});

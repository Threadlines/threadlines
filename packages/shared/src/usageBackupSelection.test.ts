import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hasOtherSwitchLogin,
  selectUsageBackup,
  usageBackupReady,
} from "./usageBackupSelection.ts";

const NOW = "2026-07-09T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const HOUR = 60 * 60_000;

const id = (value: string) => ProviderInstanceId.make(value);
const MODELS: Record<string, string> = {
  claudeAgent: "claude-fable-5",
  codex: "gpt-6-astra",
  antigravity: "gemini-4-carbon",
  acpRegistry: "community-model",
  opencode: "go-model",
  fx: "gateway-model",
  muse: "muse-model",
};

/** One login. `used` is its weekly percentage, or null when it reports no usage. */
function login(
  name: string,
  driver: string,
  used: number | null,
  extra: Partial<ServerProvider> = {},
  resetHours = 48,
): ServerProvider {
  const limitId = driver === "codex" ? "codex" : "claude";
  return {
    instanceId: id(name),
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey: `${driver}:shared` },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt: NOW,
    auth: { status: "authenticated", email: `${name}@example.invalid` },
    ...(used === null
      ? {}
      : {
          accountUsage: {
            source: driver === "codex" ? "codex-rate-limits" : "claude-oauth-usage",
            checkedAt: NOW,
            primaryLimitId: limitId,
            limits: [
              {
                limitId,
                secondary: {
                  usedPercent: used,
                  remainingPercent: 100 - used,
                  windowDurationMins: 7 * 24 * 60,
                  resetsAt: NOW_MS + resetHours * HOUR,
                },
              },
            ],
          },
        }),
    models: [{ slug: MODELS[driver]!, name: MODELS[driver]!, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...extra,
  };
}

const pick = (name: string, driver: string): ModelSelection => ({
  instanceId: id(name),
  model: MODELS[driver]!,
});
const CODEX = pick("codex", "codex");
const CARBON = pick("carbon", "antigravity");
const COPY = pick("codex-copy", "codex");
const FABLE = pick("claude", "claudeAgent");
const OPUS = { ...FABLE, model: "claude-opus-5" };

/** A second entry for the `codex` login, in a home folder of its own. */
const codexCopy = (used: number | null = null) =>
  login("codex-copy", "codex", used, {
    continuation: { groupKey: "codex:copy" },
    auth: { status: "authenticated", email: "codex@example.invalid" },
  });

/** Codex's own word that the login is out, read `minutesAgo`. */
const refused = (provider: ServerProvider, minutesAgo: number): ServerProvider => ({
  ...provider,
  accountUsage: {
    ...provider.accountUsage!,
    checkedAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(),
    ordinaryUsageAllowed: false,
  },
});

/** OpenCode Go six hours after it refused for the month, with a session window that has since reset. */
const outForMonth = (resetHours: number) =>
  login("go", "opencode", null, {
    accountUsage: {
      source: "grok-billing",
      checkedAt: new Date(NOW_MS - 6 * HOUR).toISOString(),
      limits: [
        {
          rateLimitReachedType: "monthly",
          primary: {
            usedPercent: 20,
            remainingPercent: 80,
            windowDurationMins: 5 * 60,
            resetsAt: NOW_MS - HOUR,
          },
          scoped: [
            {
              scopeLabel: "Monthly",
              usedPercent: 100,
              remainingPercent: 0,
              resetsAt: NOW_MS + resetHours * HOUR,
            },
          ],
        },
      ],
    },
  });
/** Muse signed in with a Meta account, which has a plan only while a subscription is active. */
const muse = (subscriptionActive?: boolean) =>
  login("muse", "muse", null, {
    auth: {
      status: "authenticated",
      type: "metaAccount",
      ...(subscriptionActive === undefined ? {} : { subscriptionActive }),
    },
  });
/** A long-lived Claude token whose usage figures come from another login, which is full. */
const tokenBesideFullLogin = login("claude", "claudeAgent", 100, {
  models: [
    { slug: FABLE.model, name: "Claude Fable 5", isCustom: false, capabilities: null },
    { slug: OPUS.model, name: "Claude Opus 5", isCustom: false, capabilities: null },
  ],
  auth: {
    status: "authenticated",
    type: "longLivedOAuthToken",
    email: "claude@example.invalid",
    usageEmail: "other@example.invalid",
  },
});
/** A Fable backup can also be listed as the first member of an included pool. */
const toFable = {
  accounts: [{ instanceId: id("codex") }],
  backups: [FABLE, CARBON],
  current: id("codex"),
};
const fablePeer = login("claude-work", "claudeAgent", 40);
const peerPlan = fablePeer.accountUsage!.limits[0]!;
const withFableWeek = {
  ...fablePeer,
  accountUsage: {
    ...fablePeer.accountUsage!,
    limits: [{ ...peerPlan, scoped: [{ ...peerPlan.secondary!, scopeLabel: "Fable" }] }],
  },
};
/** Codex signed in through Google Cloud, which names no account and reports no usage. */
const onGoogleCloud = login("codex", "codex", null, {
  auth: { status: "authenticated", type: "gcp" },
});

/** OpenCode with a Zen model that has a price. */
const paidZen = login("zen", "opencode", null, {
  models: [
    {
      slug: MODELS.opencode!,
      name: "Paid Zen model",
      isCustom: false,
      capabilities: null,
      billedPerUse: true,
    },
  ],
});

/** Codex on a model it reports as taking no pictures. */
const wordsOnly = login("codex", "codex", 40, {
  models: [
    {
      slug: MODELS.codex!,
      name: "Words only",
      isCustom: false,
      capabilities: { inputModalities: ["text"] },
    },
  ],
});

const base = {
  accounts: [{ instanceId: id("claude") }] as readonly UsageSwitchAccount[],
  backups: [CODEX, CARBON] as readonly ModelSelection[],
  providers: [
    login("claude", "claudeAgent", 100),
    login("codex", "codex", 40),
    login("carbon", "antigravity", null),
  ],
  current: id("claude"),
  runtimeMode: "full-access" as const,
  nowMs: NOW_MS,
};
/** Swaps the named logins, leaving the rest of the base list as it is. */
const having = (...changed: ServerProvider[]) => [
  ...base.providers.filter(
    (entry) => !changed.some((next) => next.instanceId === entry.instanceId),
  ),
  ...changed,
];

describe("selectUsageBackup", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly change: Partial<Parameters<typeof selectUsageBackup>[0]>;
    readonly expected: ModelSelection | null;
  }> = [
    { name: "takes the first listed backup", change: {}, expected: CODEX },
    {
      name: "follows the listed order, not the soonest reset",
      change: { backups: [CARBON, CODEX] },
      expected: CARBON,
    },
    {
      name: "passes over a backup whose reading says it is out",
      change: { providers: having(login("codex", "codex", 100)) },
      expected: CARBON,
    },
    {
      name: "passes over a backup this chain already used",
      change: { excluded: [id("claude"), id("codex")] },
      expected: CARBON,
    },
    {
      name: "keeps an included backup under its cap",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex"), capPercent: 30 }],
      },
      expected: CARBON,
    },
    {
      name: "lets an included backup's pool pick the login that resets soonest",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex") }, { instanceId: id("codex-work") }],
        providers: having(login("codex-work", "codex", 40, {}, 12)),
      },
      expected: { ...CODEX, instanceId: id("codex-work") },
    },
    {
      name: "refuses a second entry for a capped login",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex-capped"), capPercent: 30 }],
        backups: [CODEX],
        providers: having(
          login("codex-capped", "codex", 40, {
            auth: { status: "authenticated", email: "codex@example.invalid" },
          }),
        ),
      },
      expected: null,
    },
    {
      name: "refuses a second entry for the login that just ran out",
      change: {
        accounts: [],
        backups: [CODEX, COPY],
        providers: having(codexCopy()),
        current: id("codex"),
      },
      expected: null,
    },
    {
      name: "refuses a second entry for a login this chain already used",
      change: {
        backups: [COPY],
        providers: having(codexCopy()),
        excluded: [id("claude"), id("codex")],
      },
      expected: null,
    },
    {
      name: "refuses an included second entry for the login that just ran out",
      change: {
        accounts: [{ instanceId: id("codex-copy") }],
        backups: [CODEX, COPY, CARBON],
        providers: having(codexCopy(97)),
        current: id("codex"),
      },
      expected: CARBON,
    },
    {
      name: "refuses a login that could be a capped one it can't identify",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex-capped"), capPercent: 30 }],
        providers: having(
          login("codex-capped", "codex", null, { auth: { status: "unauthenticated" } }),
        ),
      },
      expected: CARBON,
    },
    {
      name: "takes a backup beside an uncapped login it can't identify",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex-other") }],
        providers: having(
          login("codex-other", "codex", null, { auth: { status: "unauthenticated" } }),
        ),
      },
      expected: CODEX,
    },
    {
      name: "takes a backup again once the window it was refused for has reset",
      change: { providers: having(refused(login("codex", "codex", 100, {}, -0.05), 5)) },
      expected: CODEX,
    },
    {
      name: "passes over a backup out for the month, though its session window has reset",
      change: { backups: [pick("go", "opencode"), CARBON], providers: having(outForMonth(200)) },
      expected: CARBON,
    },
    {
      name: "takes a backup again once its month has reset",
      change: { backups: [pick("go", "opencode"), CARBON], providers: having(outForMonth(-1)) },
      expected: pick("go", "opencode"),
    },
    {
      name: "ignores a reading of another account than the one it chats as",
      change: {
        accounts: [{ instanceId: id("codex") }],
        backups: [OPUS],
        providers: having(tokenBesideFullLogin),
        current: id("codex"),
      },
      expected: OPUS,
    },
    {
      name: "skips a Fable backup whose usage belongs to another login",
      change: {
        ...toFable,
        providers: having({ ...tokenBesideFullLogin, accountUsage: withFableWeek.accountUsage }),
      },
      expected: CARBON,
    },
    {
      name: "skips a backup-only Fable login with just a plan week",
      change: { ...toFable, providers: having(login("claude", "claudeAgent", 10)) },
      expected: CARBON,
    },
    {
      name: "accepts a backup-only Fable login with its own Fable week",
      change: {
        ...toFable,
        backups: [pick("claude-work", "claudeAgent")],
        providers: having(withFableWeek),
      },
      expected: pick("claude-work", "claudeAgent"),
    },
    {
      name: "skips the listed login for a peer with a Fable week despite its later reset",
      change: {
        ...toFable,
        accounts: [
          ...toFable.accounts,
          { instanceId: id("claude") },
          { instanceId: id("claude-work") },
        ],
        providers: having(login("claude", "claudeAgent", 10, {}, 12), withFableWeek),
      },
      expected: pick("claude-work", "claudeAgent"),
    },
    {
      name: "passes over a community agent, which never says whether it is signed in",
      change: {
        backups: [pick("agent", "acpRegistry"), CARBON],
        providers: having(login("agent", "acpRegistry", null, { auth: { status: "unknown" } })),
      },
      expected: CARBON,
    },
    {
      name: "never moves to Codex on Google Cloud, which is billed per use",
      change: { providers: having(onGoogleCloud) },
      expected: CARBON,
    },
    {
      name: "never moves to fx billed per use (Gemini API key)",
      change: {
        backups: [pick("fx", "fx"), CARBON],
        providers: having(
          login("fx", "fx", null, { auth: { status: "authenticated", type: "Gemini API key" } }),
        ),
      },
      expected: CARBON,
    },
    {
      name: "moves to fx signed in to a plan (chatgpt_subscription)",
      change: {
        backups: [pick("fx", "fx"), CARBON],
        providers: having(
          login("fx", "fx", null, {
            auth: { status: "authenticated", type: "chatgpt_subscription" },
          }),
        ),
      },
      expected: pick("fx", "fx"),
    },
    {
      name: "never moves to a Meta account without a subscription, which is billed per use",
      change: { backups: [pick("muse", "muse"), CARBON], providers: having(muse(false)) },
      expected: CARBON,
    },
    {
      name: "moves to a Meta account with a subscription",
      change: { backups: [pick("muse", "muse"), CARBON], providers: having(muse(true)) },
      expected: pick("muse", "muse"),
    },
    {
      name: "passes over a Meta account while nothing says whether it has a subscription",
      change: { backups: [pick("muse", "muse"), CARBON], providers: having(muse()) },
      expected: CARBON,
    },
    {
      name: "never moves to a login billed per use",
      change: {
        providers: having(
          login("codex", "codex", 40, {
            auth: { status: "authenticated", type: "apiKey", email: "codex@example.invalid" },
          }),
        ),
      },
      expected: CARBON,
    },
    {
      name: "never moves to a paid OpenCode Zen model",
      change: { backups: [pick("zen", "opencode"), CARBON], providers: having(paidZen) },
      expected: CARBON,
    },
    {
      name: "passes over a model that takes no pictures when the message has one",
      change: { withPicture: true, providers: having(wordsOnly) },
      expected: CARBON,
    },
    {
      name: "passes over a pool login whose model takes no pictures, though it resets sooner",
      change: {
        withPicture: true,
        accounts: [...base.accounts, { instanceId: id("codex") }, { instanceId: id("codex-work") }],
        providers: having(login("codex-work", "codex", 40, { models: wordsOnly.models }, 12)),
      },
      expected: CODEX,
    },
    {
      name: "moves words to a model that takes no pictures",
      change: { providers: having(wordsOnly) },
      expected: CODEX,
    },
    {
      name: "passes over a backup without the chat's access mode",
      change: {
        providers: having(login("codex", "codex", 40, { supportedRuntimeModes: ["auto"] })),
      },
      expected: CARBON,
    },
    {
      name: "leaves logins sharing the chat's history to the account pool",
      change: {
        backups: [pick("claude-work", "claudeAgent")],
        providers: having(login("claude-work", "claudeAgent", 10)),
      },
      expected: null,
    },
    {
      name: "moves on from a chat already on a backup",
      change: { current: id("codex"), excluded: [id("codex")] },
      expected: CARBON,
    },
    {
      name: "leaves a chat alone when its login is on neither list",
      change: {
        current: id("other"),
        providers: having(login("other", "claudeAgent", 100)),
      },
      expected: null,
    },
    { name: "does nothing without a list", change: { backups: [] }, expected: null },
  ];
  it.each(cases)("$name", ({ change, expected }) => {
    expect(selectUsageBackup({ ...base, ...change })).toEqual(expected);
  });
});

describe("usageBackupReady", () => {
  const pool = [...base.accounts, { instanceId: id("codex") }, { instanceId: id("codex-work") }];
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly change: Partial<Parameters<typeof usageBackupReady>[0]>;
    readonly target: ModelSelection;
    readonly expected: boolean;
  }> = [
    { name: "accepts the prepared backup", change: {}, target: CODEX, expected: true },
    {
      name: "refuses a prepared included Fable login whose usage disappeared",
      change: {
        ...toFable,
        accounts: [...toFable.accounts, { instanceId: id("claude") }],
        providers: having(login("claude", "claudeAgent", null)),
      },
      target: FABLE,
      expected: false,
    },
    {
      name: "keeps a prepared pool login when another now resets sooner",
      change: {
        accounts: pool,
        providers: having(login("codex-work", "codex", 40, {}, 12)),
      },
      target: CODEX,
      expected: true,
    },
    {
      name: "refuses a model the list does not name",
      change: {},
      target: { ...CODEX, model: "gpt-6-other" },
      expected: false,
    },
  ];
  it.each(cases)("$name", ({ change, target, expected }) => {
    expect(usageBackupReady({ ...base, ...change }, target)).toBe(expected);
  });
});

describe("hasOtherSwitchLogin", () => {
  it.each([
    {
      other: "another provider's login",
      provider: login("claude", "claudeAgent", null),
      expected: true,
    },
    {
      other: "a second login on this provider",
      provider: login("codex-work", "codex", null),
      expected: true,
    },
    { other: "a second entry for this login", provider: codexCopy(), expected: false },
    {
      other: "a signed-out login",
      provider: login("claude", "claudeAgent", null, { auth: { status: "unauthenticated" } }),
      expected: false,
    },
    {
      other: "a login that is turned off",
      provider: login("claude", "claudeAgent", null, { enabled: false }),
      expected: false,
    },
    {
      other: "a login billed per use",
      provider: login("claude", "claudeAgent", null, {
        auth: { status: "authenticated", type: "apiKey" },
      }),
      expected: false,
    },
  ])("is $expected with $other", ({ provider, expected }) => {
    const providers = [login("codex", "codex", 100), provider];

    expect(hasOtherSwitchLogin(providers, id("codex"))).toBe(expected);
  });
});

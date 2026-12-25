import {
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnId,
  type ModelSelection,
  type ServerProvider,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { usageExhausted } from "./usageAccountSelection.ts";
import {
  selectUsageBackup,
  turnSinceSwitch,
  usageBackupReady,
  withRefusedMove,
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
const muse = (subscriptionActive?: boolean, used: number | null = null) =>
  login("muse", "muse", used, {
    auth: {
      status: "authenticated",
      type: "metaAccount",
      ...(subscriptionActive === undefined ? {} : { subscriptionActive }),
    },
  });
/** A long-lived Claude token whose usage figures come from another login, which is full. */
const tokenBesideFullLogin = login("claude", "claudeAgent", 100, {
  auth: {
    status: "authenticated",
    type: "longLivedOAuthToken",
    email: "claude@example.invalid",
    usageEmail: "other@example.invalid",
  },
});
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
        backups: [pick("claude", "claudeAgent")],
        providers: having(tokenBesideFullLogin),
        current: id("codex"),
      },
      expected: pick("claude", "claudeAgent"),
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
      name: "passes over another provider's login it can't confirm",
      change: { providers: having(login("codex", "codex", null, { auth: { status: "unknown" } })) },
      expected: CARBON,
    },
    {
      name: "never moves to Codex on Google Cloud, which is billed per use",
      change: { providers: having(onGoogleCloud) },
      expected: CARBON,
    },
    {
      name: "never moves to an included login billed per use either",
      change: {
        accounts: [...base.accounts, { instanceId: id("codex") }],
        providers: having(onGoogleCloud),
      },
      expected: CARBON,
    },
    ...[
      "AI_GATEWAY_API_KEY",
      "VERCEL_OIDC_TOKEN",
      "env",
      "fx login",
      "GEMINI_API_KEY env",
      "GOOGLE_API_KEY (environment)",
      "Gemini API key",
    ].map((type) => ({
      name: `never moves to fx billed per use (${type})`,
      change: {
        backups: [pick("fx", "fx"), CARBON],
        providers: having(login("fx", "fx", null, { auth: { status: "authenticated", type } })),
      },
      expected: CARBON,
    })),
    ...["chatgpt_subscription", "Google AI Ultra"].map((type) => ({
      name: `moves to fx signed in to a plan (${type})`,
      change: {
        backups: [pick("fx", "fx"), CARBON],
        providers: having(login("fx", "fx", null, { auth: { status: "authenticated", type } })),
      },
      expected: pick("fx", "fx"),
    })),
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
      name: "passes over an included Meta account like that too",
      change: {
        accounts: [...base.accounts, { instanceId: id("muse") }],
        backups: [pick("muse", "muse"), CARBON],
        providers: having(muse()),
      },
      expected: CARBON,
    },
    {
      // The usage can be left over from the login before this one.
      name: "passes over a Meta account like that even with usage to show",
      change: { backups: [pick("muse", "muse"), CARBON], providers: having(muse(undefined, 40)) },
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
      name: "never moves to a paid OpenCode Zen model on an included login either",
      change: {
        accounts: [...base.accounts, { instanceId: id("zen") }],
        backups: [pick("zen", "opencode"), CARBON],
        providers: having(paidZen),
      },
      expected: CARBON,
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
      name: "keeps a prepared pool login when another now resets sooner",
      change: {
        accounts: pool,
        providers: having(login("codex-work", "codex", 40, {}, 12)),
      },
      target: CODEX,
      expected: true,
    },
    {
      name: "refuses one that ran out meanwhile",
      change: { providers: having(login("codex", "codex", 100)) },
      target: CODEX,
      expected: false,
    },
    {
      name: "refuses one taken off the list meanwhile",
      change: { backups: [CARBON] },
      target: CODEX,
      expected: false,
    },
    {
      name: "refuses once the chat's own login is on neither list",
      change: { accounts: [] },
      target: CODEX,
      expected: false,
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

describe("usageExhausted", () => {
  const STALE = "2026-07-08T00:00:00.000Z";
  const stale = (provider: ServerProvider): ServerProvider => ({
    ...provider,
    accountUsage: { ...provider.accountUsage!, checkedAt: STALE },
  });
  const both = [{ instanceId: id("claude") }, { instanceId: id("claude-work") }];
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly accounts?: readonly UsageSwitchAccount[];
    readonly providers: readonly ServerProvider[];
    readonly excluded?: readonly ProviderInstanceId[];
    readonly expected: boolean;
  }> = [
    {
      name: "does not wait for an account the chat may not go back to",
      providers: [login("claude", "claudeAgent", 100), login("claude-work", "claudeAgent", 40)],
      excluded: [id("claude-work")],
      expected: true,
    },
    {
      name: "is false while the chat's own account has room, though the chat already used it",
      providers: [login("claude", "claudeAgent", 40), login("claude-work", "claudeAgent", 100)],
      excluded: [id("claude")],
      expected: false,
    },
    {
      name: "is true once every account is spent",
      providers: [login("claude", "claudeAgent", 100), login("claude-work", "claudeAgent", 100)],
      expected: true,
    },
    {
      name: "counts an account at its cap",
      accounts: [both[0]!, { instanceId: id("claude-work"), capPercent: 90 }],
      providers: [login("claude", "claudeAgent", 100), login("claude-work", "claudeAgent", 91)],
      expected: true,
    },
    {
      name: "counts an old reading that was spent, since its reset is still ahead",
      providers: [
        stale(login("claude", "claudeAgent", 100)),
        login("claude-work", "claudeAgent", 100),
      ],
      expected: true,
    },
    {
      name: "waits for an account whose old reading had room",
      providers: [
        login("claude", "claudeAgent", 100),
        stale(login("claude-work", "claudeAgent", 40)),
      ],
      expected: false,
    },
    {
      name: "counts a refusal whose window has not reset",
      providers: [
        refused(login("claude", "claudeAgent", 99), 5),
        login("claude-work", "claudeAgent", 100),
      ],
      expected: true,
    },
    {
      name: "waits for a new reading once the refused window has reset",
      providers: [
        refused(login("claude", "claudeAgent", 100, {}, -0.05), 5),
        login("claude-work", "claudeAgent", 100),
      ],
      expected: false,
    },
    {
      name: "waits for a new reading once a refusal is old",
      providers: [
        refused(login("claude", "claudeAgent", 99), 20),
        login("claude-work", "claudeAgent", 100),
      ],
      expected: false,
    },
    {
      name: "does not wait for an account the chat's custom model can't move to",
      accounts: [{ instanceId: id("claude"), capPercent: 80 }, both[1]!],
      providers: [
        login("claude", "claudeAgent", 85, {
          models: [
            {
              slug: MODELS.claudeAgent!,
              name: MODELS.claudeAgent!,
              isCustom: true,
              capabilities: null,
            },
          ],
        }),
        login("claude-work", "claudeAgent", 20),
      ],
      expected: true,
    },
    {
      name: "is false when the full reading is another login's",
      providers: [tokenBesideFullLogin, login("claude-work", "claudeAgent", 100)],
      expected: false,
    },
    {
      name: "is false when the chat's own account is signed out",
      providers: [
        login("claude", "claudeAgent", 100, { auth: { status: "unauthenticated" } }),
        login("claude-work", "claudeAgent", 100),
      ],
      expected: false,
    },
  ];
  it.each(cases)("$name", ({ accounts = both, providers, excluded, expected }) => {
    expect(
      usageExhausted({
        accounts,
        providers,
        ...(excluded ? { excluded } : {}),
        selection: pick("claude", "claudeAgent"),
        runtimeMode: "full-access",
        nowMs: NOW_MS,
      }),
    ).toBe(expected);
  });
});

describe("withRefusedMove", () => {
  const messageId = MessageId.make("moved");
  const turnId = TurnId.make("refused-prompt");
  const toBackup = {
    modelSelection: pick("codex", "codex"),
    automaticSwitchFromModel: pick("claude", "claudeAgent"),
    nameIndex: 1,
  };
  const moved = { id: messageId, agentModels: { primary: toBackup } };
  const refusal = { messageId, turnId };
  const earlier = TurnId.make("refused-earlier");
  /** The message once the backup refused it in `turns`. */
  const refusedIn = (...turns: TurnId[]) => ({
    id: messageId,
    agentModels: { primary: { ...toBackup, automaticSwitchRefusedTurns: turns } },
  });

  it.each([
    { name: "the first refusal", message: moved, expected: refusedIn(turnId) },
    {
      name: "one after a Retry",
      message: refusedIn(earlier),
      expected: refusedIn(earlier, turnId),
    },
  ])("notes the turn of $name", ({ message, expected }) => {
    expect(withRefusedMove(message, refusal)).toEqual(expected);
  });

  // Each row: the refusal, or the message it names, when nothing changes.
  it.each([
    {
      name: "another message's refusal",
      refused: { ...refusal, messageId: MessageId.make("other") },
    },
    {
      name: "a message that moved nothing",
      message: {
        id: messageId,
        agentModels: { primary: { modelSelection: pick("codex", "codex"), nameIndex: 1 } },
      },
    },
    { name: "a refusal it already holds", message: refusedIn(turnId) },
  ])("leaves $name alone", ({ message = moved, refused = refusal }) => {
    expect(withRefusedMove(message, refused)).toBe(message);
  });
});

describe("turnSinceSwitch", () => {
  const before = { turnId: TurnId.make("before") };
  const refused = { turnId: TurnId.make("refused") };
  const move = {
    automaticSwitchAfterTurn: before.turnId,
    automaticSwitchRefusedTurns: [refused.turnId],
  };

  it.each([
    { name: "no turn yet", latestTurn: null, expected: false },
    // Stop can end a refused turn before the chat records it.
    { name: "the turn the move followed", latestTurn: before, expected: false },
    { name: "a turn whose message was refused", latestTurn: refused, expected: false },
    {
      name: "a turn that took the message",
      latestTurn: { turnId: TurnId.make("took") },
      expected: true,
    },
  ])("says whether the backup has the chat: $name", ({ latestTurn, expected }) => {
    expect(turnSinceSwitch(move, latestTurn)).toBe(expected);
  });
});

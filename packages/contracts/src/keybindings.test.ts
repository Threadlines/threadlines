import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import {
  KeybindingRule,
  NEWER_KEYBINDING_COMMANDS,
  ResolvedKeybindingRule,
  ResolvedKeybindingsConfigLenient,
  STATIC_KEYBINDING_COMMANDS,
} from "./keybindings.ts";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

const decodeResolvedRule = Schema.decodeUnknownEffect(ResolvedKeybindingRule as never);

it.effect("parses keybinding rules", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(KeybindingRule, {
      key: "mod+j",
      command: "terminal.toggle",
    });
    assert.strictEqual(parsed.command, "terminal.toggle");

    const parsedClose = yield* decode(KeybindingRule, {
      key: "mod+w",
      command: "terminal.close",
    });
    assert.strictEqual(parsedClose.command, "terminal.close");

    const parsedDiffToggle = yield* decode(KeybindingRule, {
      key: "mod+d",
      command: "diff.toggle",
    });
    assert.strictEqual(parsedDiffToggle.command, "diff.toggle");

    const parsedCommandPalette = yield* decode(KeybindingRule, {
      key: "mod+k",
      command: "commandPalette.toggle",
    });
    assert.strictEqual(parsedCommandPalette.command, "commandPalette.toggle");

    const parsedLocal = yield* decode(KeybindingRule, {
      key: "mod+shift+n",
      command: "chat.newLocal",
    });
    assert.strictEqual(parsedLocal.command, "chat.newLocal");

    const parsedModelPickerToggle = yield* decode(KeybindingRule, {
      key: "mod+shift+m",
      command: "modelPicker.toggle",
    });
    assert.strictEqual(parsedModelPickerToggle.command, "modelPicker.toggle");

    const parsedModelPickerJump = yield* decode(KeybindingRule, {
      key: "mod+1",
      command: "modelPicker.jump.1",
    });
    assert.strictEqual(parsedModelPickerJump.command, "modelPicker.jump.1");

    const parsedThreadPrevious = yield* decode(KeybindingRule, {
      key: "mod+shift+[",
      command: "thread.previous",
    });
    assert.strictEqual(parsedThreadPrevious.command, "thread.previous");
  }),
);

it.effect("rejects invalid command values", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decode(KeybindingRule, {
        key: "mod+j",
        command: "script.Test.run",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("accepts dynamic script run commands", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(KeybindingRule, {
      key: "mod+r",
      command: "script.setup.run",
    });
    assert.strictEqual(parsed.command, "script.setup.run");
  }),
);

it.effect("drops unknown fields in resolved keybinding rules", () =>
  decodeResolvedRule({
    command: "terminal.toggle",
    shortcut: {
      key: "j",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: true,
    },
    key: "mod+j",
  }).pipe(
    Effect.map((parsed) => {
      const view = parsed as Record<string, unknown>;
      assert.strictEqual("key" in view, false);
      assert.strictEqual(view.command, "terminal.toggle");
    }),
  ),
);

it("lists every command added since 0.15.2 as newer", () => {
  // What 0.15.2 accepts, so never edit this list: a command missing from it
  // makes those apps refuse the whole config of an updated computer.
  const knownTo0152 = [
    "terminal.toggle",
    "terminal.split",
    "terminal.new",
    "terminal.close",
    "terminal.find",
    "diff.toggle",
    "commandPalette.toggle",
    "chat.new",
    "chat.newLocal",
    "chat.find",
    "composer.stash",
    "editor.openFavorite",
    "sidebar.toggle",
    "navigate.fleet",
    "navigate.scheduled",
    "navigate.terminals",
    "navigate.back",
    "navigate.forward",
    "modelPicker.toggle",
    ...Array.from({ length: 9 }, (_, index) => `modelPicker.jump.${index + 1}`),
    "thread.previous",
    "thread.next",
    ...Array.from({ length: 9 }, (_, index) => `thread.jump.${index + 1}`),
  ];
  const added = STATIC_KEYBINDING_COMMANDS.filter((command) => !knownTo0152.includes(command));
  assert.deepStrictEqual(added, [...NEWER_KEYBINDING_COMMANDS]);
});

it.effect("leaves out a rule for a command this app doesn't know", () =>
  Effect.gen(function* () {
    const shortcut = {
      key: "j",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: true,
    };
    const known = { command: "terminal.toggle", shortcut } as const;
    const rules = yield* decode(ResolvedKeybindingsConfigLenient, [
      { command: "added.later", shortcut },
      known,
    ]);
    assert.deepStrictEqual(rules, [known]);
  }),
);

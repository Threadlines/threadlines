import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import {
  NEWER_KEYBINDING_COMMANDS,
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

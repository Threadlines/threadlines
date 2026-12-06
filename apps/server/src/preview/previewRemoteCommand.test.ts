import { PreviewRemoteCommandActionSchema } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { mapPreviewRemoteCommand } from "./previewRemoteCommand.ts";

const decodeAction = Schema.decodeUnknownSync(PreviewRemoteCommandActionSchema);

describe("mapPreviewRemoteCommand", () => {
  it("constructs clean allowlisted payloads and converts click/type coordinates to point targets", () => {
    expect(
      mapPreviewRemoteCommand(decodeAction({ _tag: "click", tabId: "tab-1", x: 120.456, y: 88.2 })),
    ).toEqual({
      operation: "click",
      input: {
        tabId: "tab-1",
        target: { point: { x: 120.46, y: 88.2 } },
      },
    });

    expect(
      mapPreviewRemoteCommand(
        decodeAction({
          _tag: "type",
          tabId: "tab-1",
          x: 50,
          y: 60,
          text: "hello",
          submit: true,
        }),
      ),
    ).toEqual({
      operation: "type",
      input: {
        tabId: "tab-1",
        target: { point: { x: 50, y: 60 } },
        text: "hello",
        submit: true,
      },
    });

    expect(
      mapPreviewRemoteCommand(decodeAction({ _tag: "console", level: "error", limit: 999 })),
    ).toEqual({
      operation: "console",
      input: {
        level: "error",
        limit: 100,
      },
    });

    expect(
      mapPreviewRemoteCommand(decodeAction({ _tag: "network", failedOnly: true, limit: 25 })),
    ).toEqual({
      operation: "network",
      input: {
        failedOnly: true,
        limit: 25,
      },
    });
  });

  it("rejects non-HTTP URLs and disallows dangerous operations at the schema boundary", () => {
    expect(() =>
      mapPreviewRemoteCommand(decodeAction({ _tag: "navigate", url: "file:///etc/passwd" })),
    ).toThrow(/Unsupported URL scheme/);

    expect(() =>
      mapPreviewRemoteCommand(decodeAction({ _tag: "openTab", url: "javascript:alert(1)" })),
    ).toThrow(/Unsupported URL scheme/);

    // Dangerous operations must not decode at all.
    for (const forbidden of [
      { _tag: "evaluate", expression: "1+1" },
      { _tag: "upload", target: { selector: "input" }, files: ["/etc/hosts"] },
      { _tag: "dialog", accept: true },
    ]) {
      expect(() => decodeAction(forbidden), forbidden._tag).toThrow();
    }
  });
});

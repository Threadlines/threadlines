import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_SERVER_SETTINGS, STATIC_KEYBINDING_COMMANDS } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  APP_PLACES,
  placeIdFromHref,
  placeMarkdownLink,
  placePathLabel,
  placeRoute,
} from "./appPlaces.ts";
import { DEFAULT_KEYBINDINGS } from "./keybindings.ts";

describe("app places", () => {
  it("is one tree: unique ids, parents that exist, rows in sections, sections on pages with routes", () => {
    const byId = new Map(APP_PLACES.map((place) => [place.id, place]));
    expect(byId.size).toBe(APP_PLACES.length);
    for (const place of APP_PLACES) {
      const parent = "parent" in place ? byId.get(place.parent) : undefined;
      if (place.kind === "page") {
        expect(place.route.to.startsWith("/"), place.id).toBe(true);
      } else if (place.kind === "section") {
        expect(parent?.kind, place.id).toBe("page");
      } else {
        expect(parent?.kind, place.id).toBe("section");
      }
    }
  });

  it("words every choice it reports with a label, from the default settings", () => {
    for (const place of APP_PLACES) {
      if (!("value" in place) || place.value.kind !== "choice") continue;
      const current = place.value.read(DEFAULT_SERVER_SETTINGS);
      expect(place.value.options, place.id).toHaveProperty(current);
    }
  });

  it("names a place as the screen does and links it", () => {
    expect(placePathLabel("threads.agentThreads")).toBe(
      "Settings › Agent abilities › What agents may do › Agents can start threads",
    );
    expect(placePathLabel("fleet.worksWith")).toBe("Fleet › Works with other computers");
    expect(placeRoute("connections.threadlinesCommand")).toEqual({
      to: "/settings/connections",
      search: { section: "agents" },
    });
    expect(placeMarkdownLink("threads.enableRooms")).toBe(
      "[Settings › Agent abilities › Rooms › Rooms](threadlines-place:threads.enableRooms)",
    );
    expect(placeIdFromHref("threadlines-place:threads.enableRooms")).toBe("threads.enableRooms");
    expect(placeIdFromHref("threadlines-place:threads.claudeSuggestions")).toBe(
      "providers.claudeSuggestions",
    );
    expect(placeIdFromHref("threadlines-place:threads.codexSuggestions")).toBe(
      "providers.codexSuggestions",
    );
    expect(placeRoute("issues")).toEqual({ to: "/issues" });
    expect(placePathLabel("sourceControl.issueTrackers")).toBe(
      "Settings › Source Control › Issue trackers",
    );
    expect(placeIdFromHref("threadlines-place:nowhere.atAll")).toBeNull();
    expect(placeIdFromHref("https://example.com")).toBeNull();
  });

  it("puts each row of the December 2026 rework on its new page", () => {
    expect(placeRoute("general.alertSound")).toEqual({ to: "/settings/alerts" });
    expect(placeRoute("general.openLinksIn")).toEqual({ to: "/settings/browser" });
    expect(placeRoute("threads.agentThreads")).toEqual({ to: "/settings/abilities" });
    expect(placeRoute("threads.agentChatReading")).toEqual({ to: "/settings/abilities" });
    expect(placeRoute("sourceControl.defaultCommitAction")).toEqual({ to: "/settings/commits" });
    expect(placeRoute("sourceControl.worktreesDirectory")).toEqual({ to: "/settings/worktrees" });
    expect(placeRoute("connections.assistantAlerts")).toEqual({ to: "/settings/alerts" });
    expect(placeIdFromHref("threadlines-place:general.diagnostics")).toBe("settings.diagnostics");
    expect(placeIdFromHref("threadlines-place:sourceControl.textGeneration")).toBe(
      "sourceControl.commitsAndBranches",
    );
  });
});

describe("shared package exports and keybindings doc sync", () => {
  const pkgRoot = fileURLToPath(new URL("../", import.meta.url));
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

  it("uses explicit subpath exports only, with no barrel index", () => {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
      exports: Record<string, { import: string; types: string }>;
    };
    expect(Object.keys(pkg.exports)).not.toContain(".");
    expect(existsSync(join(pkgRoot, "src", "index.ts"))).toBe(false);
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      expect(existsSync(join(pkgRoot, target.import)), `${subpath} -> ${target.import}`).toBe(true);
    }
  });

  it("keeps KEYBINDINGS.md defaults and commands synced with code", () => {
    const doc = readFileSync(join(repoRoot, "KEYBINDINGS.md"), "utf8");
    const defaultsMatch = /## Defaults\s+```json\n([\s\S]*?)\n```/.exec(doc);
    expect(defaultsMatch).not.toBeNull();
    const documentedDefaults = JSON.parse(defaultsMatch![1]!) as ReadonlyArray<{
      key: string;
      command: string;
      when?: string;
    }>;
    // The jump commands (1..9) are described in prose directly below the JSON block.
    const expectedExplicit = DEFAULT_KEYBINDINGS.filter(
      (rule) =>
        !rule.command.startsWith("thread.jump.") && !rule.command.startsWith("modelPicker.jump."),
    );
    expect(documentedDefaults).toEqual(expectedExplicit);

    for (const command of STATIC_KEYBINDING_COMMANDS) {
      if (command.startsWith("thread.jump.") || command.startsWith("modelPicker.jump.")) {
        if (command.endsWith(".1") || command.endsWith(".9")) {
          expect(doc, command).toContain(`\`${command}\``);
        }
        continue;
      }
      expect(doc, command).toContain(`\`${command}\``);
    }
  });
});

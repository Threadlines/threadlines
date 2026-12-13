import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { SettingsSection } from "./settingsLayout";
import { UsageSwitchAccountsControl } from "./UsageSwitchAccountsRow";

function provider(id: string, name: string, email: string, groupKey = "shared"): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    displayName: name,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email },
    continuation: { groupKey },
    checkedAt: new Date(0).toISOString(),
    accountUsage: {
      source: "claude-oauth-usage",
      primaryLimitId: "claude",
      checkedAt: new Date(0).toISOString(),
      limits: [
        {
          limitId: "claude",
          secondary: { windowDurationMins: 10_080, usedPercent: 25, remainingPercent: 75 },
          scoped: [
            {
              scopeLabel: "Fable",
              windowDurationMins: 10_080,
              usedPercent: 15,
              remainingPercent: 85,
            },
            {
              scopeLabel: "Opus",
              windowDurationMins: 10_080,
              usedPercent: 10,
              remainingPercent: 90,
            },
          ],
        },
      ],
    },
    models: [],
    skills: [],
    slashCommands: [],
  };
}

const first = provider("claudeAgent", "Claude", "work@example.com");
const second = provider("claude_team", "Team", "team@example.com");
const separate = provider("claude_solo", "Solo", "solo@example.com", "separate");
const providers = [first, second, separate];

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
}

describe("automatic account switching", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("opts in by ID and saves the whole selection only after the caps are valid", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    await render(
      <SettingsSection place="threads.keepingGoing">
        <UsageSwitchAccountsControl accounts={[]} providers={providers} save={save} />
      </SettingsSection>,
    );
    await page.getByRole("button", { name: "Choose accounts" }).click();
    const primary = page.getByRole("switch", { name: "Include Claude", exact: true });
    const team = page.getByRole("switch", { name: /Team/ });
    await expect.element(primary).not.toBeChecked();
    await expect.element(team).not.toBeChecked();
    await expect.element(page.getByRole("switch", { name: /Solo/ })).not.toBeInTheDocument();
    // Friendly usage summary is shown without exposing raw instance IDs when names are unique.
    await expect.element(page.getByRole("dialog")).not.toMatchTextContent("claude_team");
    await primary.click();
    await page.getByRole("button", { name: /Reserve caps/ }).click();
    const cap = page.getByRole("spinbutton", { name: "Account cap (%)" });
    const hours = page.getByRole("spinbutton", { name: /Lift caps/ });
    const submit = page.getByRole("button", { name: "Save", exact: true });
    await expect.element(cap).toHaveValue(100);
    await expect.element(hours).toHaveValue(5);
    await cap.fill("101");
    await expect.element(submit).toBeDisabled();
    await cap.fill("90");
    await hours.fill("");
    await expect.element(submit).toBeDisabled();
    await hours.fill("0");
    const add = page.getByRole("button", { name: "Add model cap" });
    await add.click();
    await page.getByRole("spinbutton", { name: "Model cap (%)" }).fill("80");
    await add.click();
    await page.getByRole("button", { name: "Remove model cap 2" }).click();
    await team.click();
    expect(save).not.toHaveBeenCalled();
    const dialog = page.getByRole("dialog").element();
    await waitForProductionStyles();
    await document.fonts.ready;
    const { innerWidth, innerHeight } = window;
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    try {
      root.classList.remove("dark");
      const light = getComputedStyle(dialog).backgroundColor;
      await page.viewport(390, 844);
      root.classList.add("dark");
      await vi.waitFor(() => expect(getComputedStyle(dialog).backgroundColor).not.toBe(light));
      const accountInput = cap.first().element().getBoundingClientRect();
      const hoursInput = hours.first().element().getBoundingClientRect();
      expect(accountInput.top).toBeCloseTo(hoursInput.top, 0);
      expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
      await expect.element(submit).toBeVisible();
    } finally {
      root.classList.toggle("dark", wasDark);
      await page.viewport(innerWidth, innerHeight);
    }
    await submit.click();
    expect(save).toHaveBeenCalledExactlyOnceWith([
      { instanceId: first.instanceId, capPercent: 90, releaseHours: 0, modelCaps: { Fable: 80 } },
      { instanceId: second.instanceId, capPercent: 100, releaseHours: 5 },
    ]);
  });

  it("refuses to overwrite an account choice changed elsewhere while editing", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const renderChoices = (capPercent: number) => (
      <UsageSwitchAccountsControl
        accounts={[{ instanceId: first.instanceId, capPercent }]}
        providers={providers}
        save={save}
      />
    );
    const screen = await render(renderChoices(90));
    await page.getByRole("button", { name: "Choose accounts" }).click();
    const cap = page.getByRole("spinbutton", { name: "Account cap (%)" });
    await cap.fill("85");
    await screen.rerender(renderChoices(90));
    await expect.element(cap).toHaveValue(85);
    await expect.element(cap).toBeEnabled();
    await screen.rerender(renderChoices(80));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Settings changed elsewhere. Reopen this dialog to see the latest choices.",
      );
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(save).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Choose accounts" }).click();
    await expect.element(cap).toHaveValue(80);
  });

  it("keeps a missing account removable, leaves settings alone on cancel and retries a failed save", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    await render(
      <UsageSwitchAccountsControl
        accounts={[{ instanceId: first.instanceId }]}
        providers={[]}
        save={save}
      />,
    );
    const open = page.getByRole("button", { name: "Choose accounts" });
    const toggle = page.getByRole("switch", { name: /\(claudeAgent\)/ });
    await open.click();
    await toggle.click();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(save).not.toHaveBeenCalled();
    await open.click();
    await expect.element(toggle).toBeChecked();
    await toggle.click();
    const submit = page.getByRole("button", { name: "Save", exact: true });
    await submit.click();
    const alert = page.getByRole("alert");
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toBe(
      "Your account choices could not be saved. Please try again.",
    );
    await submit.click();
    expect(save).toHaveBeenLastCalledWith([]);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});

import { createFileRoute } from "@tanstack/react-router";

// In a folder, not settings.browser.tsx: the browser test runner takes every
// *.browser.tsx file for a test.
import { BrowserSettingsPanel } from "../../components/settings/BrowserSettings";

function RouteBrowserSettingsPanel() {
  return <BrowserSettingsPanel />;
}

export const Route = createFileRoute("/settings/browser")({
  component: RouteBrowserSettingsPanel,
});

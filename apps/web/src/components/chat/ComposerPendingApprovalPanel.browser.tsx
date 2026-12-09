import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";

import { ApprovalRequestId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";

describe("ComposerPendingApprovalPanel allowedDomains", () => {
  it("lists every requested network host outside the command detail and above ApprovalNotes", async () => {
    const hosts = [
      ...Array.from({ length: 100 }, (_, index) => `host-${index}.example.com`),
      "final-101.example.com",
    ];
    const mounted = await render(
      <ComposerPendingApprovalPanel
        pendingCount={1}
        approval={{
          requestId: ApprovalRequestId.make("req-domains"),
          requestKind: "command",
          createdAt: "2026-12-08T20:00:00.000Z",
          toolName: "Bash",
          detail: "./run-checks --publish-report",
          reason: "Command requests extra network hosts outside the sandbox allowlist.",
          allowedDomains: hosts,
        }}
      />,
    );
    try {
      await document.fonts.ready;
      await expect
        .element(page.getByTestId("pending-approval-detail"))
        .toHaveTextContent("./run-checks --publish-report");
      const domainsEl = document.querySelector<HTMLElement>(
        '[data-pending-approval-allowed-domains="true"]',
      );
      expect(domainsEl).not.toBeNull();
      expect(domainsEl?.textContent).toContain("Requested network hosts for this command:");
      expect(domainsEl?.textContent).toContain("host-0.example.com");
      expect(domainsEl?.textContent).toContain("final-101.example.com");
      // Rendered above ApprovalNotes so a long explanation cannot push hosts below its scroll box.
      const notesEl = document.querySelector<HTMLElement>('[data-pending-approval-notes="true"]');
      expect(notesEl).not.toBeNull();
      expect(domainsEl!.compareDocumentPosition(notesEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("omits the network access row when no extra domains are requested", async () => {
    const mounted = await render(
      <ComposerPendingApprovalPanel
        pendingCount={1}
        approval={{
          requestId: ApprovalRequestId.make("req-plain"),
          requestKind: "command",
          createdAt: "2026-12-08T20:00:00.000Z",
          toolName: "Bash",
          detail: "git status",
        }}
      />,
    );
    try {
      expect(document.querySelector('[data-pending-approval-allowed-domains="true"]')).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });
});

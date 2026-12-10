import { describe, expect, it } from "vite-plus/test";

import {
  filterDeviceAxSnapshot,
  formatDeviceAxTreeText,
  parseAndroidAxTree,
  parseIosAxTree,
} from "./deviceAccessibility.ts";

describe("deviceAccessibility tree parsers", () => {
  it("preserves Android scrollable containers and resourceId nodes even when unlabeled and near full screen", () => {
    const snapshot = parseAndroidAxTree([
      { bounds: { left: 0, top: 0, right: 1080, bottom: 2400 } },
      {
        bounds: { left: 0, top: 100, right: 1080, bottom: 2350 },
        className: "androidx.recyclerview.widget.RecyclerView",
        resourceId: "com.example.app:id/feed_list",
        scrollable: true,
        depth: 1,
      },
      {
        bounds: { left: 32, top: 200, right: 1048, bottom: 320 },
        className: "android.widget.Button",
        text: "Sign in",
        resourceId: "com.example.app:id/btn_sign_in",
        clickable: true,
        enabled: true,
        depth: 2,
      },
      {
        // Pure anonymous wrapper with no identity or interactive traits is skipped.
        bounds: { left: 0, top: 0, right: 500, bottom: 500 },
        className: "android.widget.FrameLayout",
      },
    ]);

    expect(snapshot.screenWidth).toBe(1080);
    expect(snapshot.screenHeight).toBe(2400);
    expect(snapshot.totalCount).toBe(2);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.nodes[0]).toMatchObject({
      role: "RecyclerView",
      resourceId: "com.example.app:id/feed_list",
      scrollable: true,
      depth: 1,
    });
    expect(snapshot.nodes[1]).toMatchObject({
      role: "Button",
      label: "Sign in",
      resourceId: "com.example.app:id/btn_sign_in",
      clickable: true,
      depth: 2,
    });
  });

  it("preserves iOS hierarchy depth, AXUniqueId, and reports truthful truncation", () => {
    const snapshot = parseIosAxTree(
      [
        {
          type: "Application",
          AXLabel: "Demo",
          frame: { x: 0, y: 0, width: 390, height: 844 },
          children: [
            {
              type: "ScrollView",
              AXUniqueId: "main-scroll",
              frame: { x: 0, y: 0, width: 390, height: 844 },
              children: [
                {
                  type: "Button",
                  AXLabel: "Checkout",
                  AXUniqueId: "checkout-btn",
                  frame: { x: 16, y: 700, width: 358, height: 48 },
                },
              ],
            },
          ],
        },
      ],
      { limit: 2 },
    );

    expect(snapshot.screenWidth).toBe(390);
    expect(snapshot.screenHeight).toBe(844);
    expect(snapshot.totalCount).toBe(3);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.nodes).toHaveLength(2);
    expect(snapshot.nodes[0]).toMatchObject({ role: "Application", label: "Demo", depth: 0 });
    expect(snapshot.nodes[1]).toMatchObject({
      role: "ScrollView",
      resourceId: "main-scroll",
      scrollable: true,
      depth: 1,
    });
  });

  it("filters and formats a tree snapshot clearly", () => {
    const snapshot = parseAndroidAxTree([
      { bounds: { left: 0, top: 0, right: 1000, bottom: 2000 } },
      {
        bounds: { left: 10, top: 20, right: 210, bottom: 80 },
        className: "android.widget.Button",
        text: "Continue",
        resourceId: "com.app:id/continue",
        clickable: true,
        depth: 1,
      },
      {
        bounds: { left: 10, top: 100, right: 210, bottom: 160 },
        className: "android.widget.TextView",
        text: "Terms",
        depth: 1,
      },
    ]);

    const filtered = filterDeviceAxSnapshot(snapshot, { search: "continue" });
    expect(filtered.nodes).toHaveLength(1);
    expect(filtered.totalCount).toBe(1);
    expect(filtered.truncated).toBe(false);

    const text = formatDeviceAxTreeText(filtered, {
      deviceName: "Pixel 9",
      version: "Android 16",
      appId: "com.app",
    });
    expect(text).toContain("Pixel 9 (Android 16) app=com.app screen=1000x2000");
    expect(text).toContain('Button "Continue" [id=com.app:id/continue, clickable] @(10,20 200x60)');
  });

  it("handles >500 nodes without dropping node 501, preserves upstream truncation on search, and keeps deep nesting distinct", () => {
    const rawNodes: Array<Record<string, unknown>> = [
      { bounds: { left: 0, top: 0, right: 1080, bottom: 2400 } },
    ];
    for (let index = 1; index <= 520; index += 1) {
      rawNodes.push({
        bounds: { left: 0, top: index * 2, right: 200, bottom: index * 2 + 2 },
        className: "android.widget.TextView",
        text: index === 505 ? "Target Row 505" : `Row ${index}`,
        depth: index === 505 ? 11 : index === 504 ? 10 : 2,
      });
    }
    const full = parseAndroidAxTree(rawNodes);
    expect(full.truncated).toBe(false);
    expect(full.totalCount).toBe(520);
    const found = filterDeviceAxSnapshot(full, { search: "Target Row 505" });
    expect(found.nodes).toHaveLength(1);
    expect(found.truncated).toBe(false);

    // When the upstream snapshot itself was truncated, search must still report truncated: true.
    const capped = parseAndroidAxTree(rawNodes, { limit: 100 });
    expect(capped.truncated).toBe(true);
    const cappedSearch = filterDeviceAxSnapshot(capped, { search: "Target Row 505" });
    expect(cappedSearch.nodes).toHaveLength(0);
    expect(cappedSearch.truncated).toBe(true);

    // Depths 10 and 11 indent differently so hierarchy depth stays unambiguous.
    const formatted = formatDeviceAxTreeText(full);
    expect(formatted).toContain(`${"  ".repeat(10)}TextView "Row 504"`);
    expect(formatted).toContain(`${"  ".repeat(11)}TextView "Target Row 505"`);
  });
});

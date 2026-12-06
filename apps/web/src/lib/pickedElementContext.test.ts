import { describe, expect, it } from "vite-plus/test";

import {
  formatPickedElementContextBlock,
  formatPickedElementGroupBlock,
  parsePickedElementContextBlock,
  parsePickedElementGroupBlock,
  pickedElementContextDedupKey,
  pickedElementFromPreview,
  type PickedElementContext,
} from "./pickedElementContext";

describe("pickedElementContext rich metadata and container paths", () => {
  const sample: PickedElementContext = {
    note: "Align icon with label",
    styleChanges: [{ property: "padding", from: "8px", to: "12px" }],
    tagName: "button",
    role: "button",
    name: "Save",
    selector: "#save",
    text: "Save",
    width: 84,
    height: 32,
    url: "http://localhost:5173/settings",
    className: "btn btn-primary",
    testId: "save-settings",
    computedStyles: [
      { property: "display", value: "inline-flex" },
      { property: "font-size", value: "14px" },
    ],
    framework: {
      name: "react",
      component: "SaveButton",
      source: "src/components/SaveButton.tsx:42:4",
      provenance: "dev-metadata",
    },
    frameUrl: "http://localhost:5173/embed/form",
    containerPath: [
      { kind: "frame", selector: "iframe#settings-frame" },
      { kind: "shadow", selector: "x-card:nth-of-type(2)" },
    ],
  };

  it("round-trips rich metadata through single-element blocks", () => {
    const block = formatPickedElementContextBlock(sample);
    const inner = block.replace(/^<selected_element>\n|\n<\/selected_element>$/g, "");
    const parsed = parsePickedElementContextBlock(inner);
    expect(parsed).toEqual({
      ...sample,
      text: null, // text equals name so formatter omits duplicate text line
    });
  });

  it("round-trips rich metadata through grouped blocks and separates duplicate root-local selectors", () => {
    const second: PickedElementContext = {
      ...sample,
      groupId: "group-1",
      containerPath: [
        { kind: "frame", selector: "iframe#settings-frame" },
        { kind: "shadow", selector: "x-card:nth-of-type(3)" },
      ],
    };
    const first: PickedElementContext = { ...sample, groupId: "group-1" };

    expect(pickedElementContextDedupKey(first)).not.toBe(pickedElementContextDedupKey(second));

    const block = formatPickedElementGroupBlock([first, second]);
    const inner = block.replace(/^<selected_elements>\n|\n<\/selected_elements>$/g, "");
    const parsed = parsePickedElementGroupBlock(inner);
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0]?.containerPath).toEqual(first.containerPath);
    expect(parsed?.[1]?.containerPath).toEqual(second.containerPath);
    expect(parsed?.[0]?.framework).toEqual(first.framework);
    expect(parsed?.[0]?.testId).toBe("save-settings");
  });

  it("copies rich metadata from DesktopPreviewPickedElement via pickedElementFromPreview", () => {
    const converted = pickedElementFromPreview({
      note: sample.note,
      styleChanges: sample.styleChanges,
      tagName: sample.tagName,
      role: sample.role,
      name: sample.name,
      selector: sample.selector,
      text: sample.text,
      rect: { x: 10, y: 20, width: 84, height: 32 },
      url: sample.url,
      ...(sample.className === undefined ? {} : { className: sample.className }),
      ...(sample.testId === undefined ? {} : { testId: sample.testId }),
      ...(sample.computedStyles === undefined ? {} : { computedStyles: sample.computedStyles }),
      ...(sample.framework === undefined ? {} : { framework: sample.framework }),
      ...(sample.frameUrl === undefined ? {} : { frameUrl: sample.frameUrl }),
      ...(sample.containerPath === undefined ? {} : { containerPath: sample.containerPath }),
    });
    expect(converted).toEqual(sample);
  });
});

import { describe, expect, it } from "vite-plus/test";

import { buildExpandedImagePreview } from "./ExpandedImagePreview";

describe("buildExpandedImagePreview", () => {
  it("lists the pictures it can show, those still to load included", () => {
    const load = async () => "data:image/png;base64,AAAA";
    const preview = buildExpandedImagePreview(
      [
        { id: "named", name: "named.png", path: "/work/named.png" },
        { id: "stored", name: "stored.png", load },
        { id: "clicked", name: "clicked.png", previewUrl: "data:image/png;base64,BBBB" },
      ],
      "clicked",
    );
    expect(preview).toEqual({
      images: [
        { name: "stored.png", load },
        { name: "clicked.png", src: "data:image/png;base64,BBBB" },
      ],
      index: 1,
    });
  });
});

import { describe, expect, it } from "vite-plus/test";
import { areFilesystemPathsEqual, normalizeFilesystemPathForComparison } from "./path.ts";

describe("path helpers", () => {
  it("normalizes filesystem paths according to their path shape", () => {
    expect(normalizeFilesystemPathForComparison(" C:/Work/Repo/ ")).toBe("c:\\work\\repo");
    expect(normalizeFilesystemPathForComparison("/Work/Repo/")).toBe("/Work/Repo");
    expect(normalizeFilesystemPathForComparison("/")).toBe("/");
  });

  it("compares equivalent Windows path spellings", () => {
    expect(areFilesystemPathsEqual("C:\\Work\\Repo", "c:/work/repo/")).toBe(true);
    expect(areFilesystemPathsEqual("C:\\Work\\Repo", "C:\\Work\\Other")).toBe(false);
    expect(areFilesystemPathsEqual("//server/share/Repo/", "\\\\SERVER\\share\\repo")).toBe(true);
  });
});

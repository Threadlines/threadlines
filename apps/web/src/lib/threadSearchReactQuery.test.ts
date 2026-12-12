import { describe, expect, it } from "vite-plus/test";
import { canSearchThreadContent, canSearchThreads } from "./threadSearchReactQuery";

it("searches archive metadata for short queries but never on an empty palette", () => {
  expect(canSearchThreads("UI")).toBe(true);
  expect(canSearchThreads(' "" ')).toBe(false);
  expect(canSearchThreads("")).toBe(false);
});

describe("canSearchThreadContent", () => {
  it("requires at least one trigram-searchable token", () => {
    expect(canSearchThreadContent("navbar")).toBe(true);
    expect(canSearchThreadContent("UI navbar")).toBe(true);
    expect(canSearchThreadContent(`"UI x"`)).toBe(true);
    expect(canSearchThreadContent(`"UI"`)).toBe(false);
    expect(canSearchThreadContent("UI x")).toBe(false);
    expect(canSearchThreadContent("  ")).toBe(false);
  });
});

import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveDirectoryListing } from "./useMarkdownFileLinkKinds";

const browse = vi.hoisted(() => vi.fn());
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: () => ({ filesystem: { browse } }),
}));

const environmentId = EnvironmentId.make("env-markdown");
const resolve = (path: string) => resolveDirectoryListing(environmentId, path, undefined);

describe("Markdown directory listings", () => {
  afterEach(() => {
    vi.useRealTimers();
    browse.mockReset();
  });

  it("shares a failed browse and retries after 20 seconds", async () => {
    vi.useFakeTimers();
    browse.mockRejectedValueOnce(new Error("missing directory")).mockResolvedValueOnce({
      entries: [{ fullPath: "/missing/created" }],
    });

    const first = resolve("/missing/");
    expect(resolve("/missing/")).toBe(first);
    expect(await first).toBeNull();
    vi.advanceTimersByTime(19_999);
    expect(await resolve("/missing")).toBeNull();
    expect(browse).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(await resolve("/missing/")).toEqual(new Set(["/missing/created"]));
    expect(browse).toHaveBeenCalledTimes(2);
  });

  it("keeps a successful listing for a minute", async () => {
    vi.useFakeTimers();
    browse
      .mockResolvedValueOnce({ entries: [{ fullPath: "/project/src" }] })
      .mockResolvedValueOnce({ entries: [] });
    const result = await resolve("/project/");
    expect(result).toEqual(new Set(["/project/src"]));
    vi.advanceTimersByTime(59_999);
    expect(await resolve("/project/")).toBe(result);
    vi.advanceTimersByTime(1);
    expect(await resolve("/project/")).toEqual(new Set());
    expect(browse).toHaveBeenCalledTimes(2);
  });

  it("evicts older entries when failed lookups fill the cache", async () => {
    browse.mockRejectedValue(new Error("missing"));
    for (let index = 0; index <= 256; index++) {
      await resolve(`/unknown/${index}/`);
    }
    await resolve("/unknown/256/");
    expect(browse).toHaveBeenCalledTimes(257);
    await resolve("/unknown/0/");
    expect(browse).toHaveBeenCalledTimes(258);
  });
});

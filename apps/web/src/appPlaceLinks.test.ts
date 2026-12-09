import { EnvironmentId } from "@threadlines/contracts";
import { placeHref } from "@threadlines/shared/appPlaces";
import { describe, expect, it } from "vite-plus/test";

import { placeIdFromArrivalHash, resolvePlaceLink } from "./appPlaceLinks";
import { placeArrivalHash } from "./placeArrival";

const THIS_MAC = EnvironmentId.make("environment-this-mac");
const WINDOWS_PC = EnvironmentId.make("environment-windows-pc");

const fromThread = (href: string, threadEnvironmentId: EnvironmentId | null) =>
  resolvePlaceLink({
    href,
    threadEnvironmentId,
    primaryEnvironmentId: THIS_MAC,
    isDesktopApp: true,
  });

describe("resolvePlaceLink", () => {
  it("names a desktop app place without linking anywhere in a browser or on a phone", () => {
    const inBrowser = (href: string) =>
      resolvePlaceLink({
        href,
        threadEnvironmentId: THIS_MAC,
        primaryEnvironmentId: THIS_MAC,
        isDesktopApp: false,
      });
    expect(inBrowser(placeHref("connections.threadlinesCommand"))).toEqual({
      kind: "desktopOnly",
      placeId: "connections.threadlinesCommand",
    });
    expect(inBrowser(placeHref("threads.agentThreads"))).toMatchObject({ kind: "open" });
  });

  it("opens a known place with the search that reveals it, and ignores unknown ones", () => {
    expect(fromThread(placeHref("threads.agentThreads"), THIS_MAC)).toEqual({
      kind: "open",
      placeId: "threads.agentThreads",
      href: "/settings/abilities",
    });
    expect(fromThread(placeHref("plugins.skills"), THIS_MAC)).toMatchObject({
      kind: "open",
      href: "/settings/plugins?tab=skills&environment=environment-this-mac",
    });
    expect(fromThread("threadlines-place:threads.renamedSince", THIS_MAC)).toBeNull();
    expect(fromThread("https://example.com", THIS_MAC)).toBeNull();
  });

  it("opens Plugins & Skills on the thread's computer and project", () => {
    expect(
      resolvePlaceLink({
        href: placeHref("plugins.skills"),
        threadEnvironmentId: WINDOWS_PC,
        primaryEnvironmentId: THIS_MAC,
        isDesktopApp: true,
        threadProjectRoot: "C:/code/site",
      }),
    ).toMatchObject({
      kind: "open",
      href: "/settings/plugins?tab=skills&environment=environment-windows-pc&project=C%3A%2Fcode%2Fsite",
    });
  });

  it("names another computer's setting without opening this computer's", () => {
    expect(fromThread(placeHref("threads.agentThreads"), WINDOWS_PC)).toEqual({
      kind: "elsewhere",
      placeId: "threads.agentThreads",
      environmentId: WINDOWS_PC,
    });
    // This device's settings and the desktop app's are here whatever the thread.
    expect(fromThread(placeHref("general.alerts"), WINDOWS_PC)).toMatchObject({
      kind: "open",
      href: "/settings/alerts",
    });
    expect(fromThread(placeHref("connections.threadlinesCommand"), WINDOWS_PC)).toMatchObject({
      kind: "open",
      href: "/settings/connections?section=agents",
    });
    // Pages that pick their own computer, and pages that span computers, open.
    expect(fromThread(placeHref("instructions.files"), WINDOWS_PC)).toMatchObject({
      kind: "open",
    });
    expect(
      resolvePlaceLink({
        href: placeHref("sourceControl.branchPrefix"),
        threadEnvironmentId: WINDOWS_PC,
        primaryEnvironmentId: THIS_MAC,
        isDesktopApp: true,
        threadProjectRoot: "C:/code/site",
      }),
    ).toMatchObject({
      kind: "open",
      href: "/settings/commits?environment=environment-windows-pc&project=C%3A%2Fcode%2Fsite",
    });
    expect(fromThread(placeHref("scheduled"), WINDOWS_PC)).toMatchObject({ kind: "open" });
  });

  it("opens Commits & pull requests and Worktrees on the thread's computer and project", () => {
    const inProject = (href: string) =>
      resolvePlaceLink({
        href,
        threadEnvironmentId: WINDOWS_PC,
        primaryEnvironmentId: THIS_MAC,
        isDesktopApp: true,
        threadProjectRoot: "C:/code/site",
      });
    expect(inProject(placeHref("sourceControl.defaultCommitAction"))).toMatchObject({
      kind: "open",
      href: "/settings/commits?environment=environment-windows-pc&project=C%3A%2Fcode%2Fsite",
    });
    expect(inProject(placeHref("sourceControl.agentGitCommits"))).toMatchObject({
      kind: "open",
      href: "/settings/commits?environment=environment-windows-pc&project=C%3A%2Fcode%2Fsite",
    });
    expect(inProject(placeHref("sourceControl.worktreesDirectory"))).toMatchObject({
      kind: "open",
      href: "/settings/worktrees?environment=environment-windows-pc&project=C%3A%2Fcode%2Fsite",
    });
  });

  it("names the built-in browser's settings without linking outside the desktop app", () => {
    expect(
      resolvePlaceLink({
        href: placeHref("general.openLinksIn"),
        threadEnvironmentId: THIS_MAC,
        primaryEnvironmentId: THIS_MAC,
        isDesktopApp: false,
      }),
    ).toEqual({ kind: "desktopOnly", placeId: "general.openLinksIn" });
    expect(fromThread(placeHref("general.openLinksIn"), THIS_MAC)).toMatchObject({
      kind: "open",
      href: "/settings/browser",
    });
  });

  it("opens a Fleet section on the thread's computer's page", () => {
    expect(fromThread(placeHref("fleet.worksWith"), WINDOWS_PC)).toMatchObject({
      kind: "open",
      href: `/fleet/${WINDOWS_PC}`,
    });
    expect(fromThread(placeHref("fleet.sourceControl"), WINDOWS_PC)).toMatchObject({
      kind: "open",
      href: `/fleet/${WINDOWS_PC}`,
    });
    expect(fromThread(placeHref("fleet.worksWith"), null)).toMatchObject({
      href: `/fleet/${THIS_MAC}`,
    });
    expect(fromThread(placeHref("fleet"), WINDOWS_PC)).toMatchObject({ href: "/fleet" });
  });
});

describe("place arrival hash", () => {
  it("round-trips the place and ignores other hashes", () => {
    expect(placeArrivalHash("fleet.worksWith", 3)).toBe("place=fleet.worksWith&n=3");
    expect(placeIdFromArrivalHash(placeArrivalHash("fleet.worksWith", 3))).toBe("fleet.worksWith");
    expect(placeIdFromArrivalHash("place=nowhere.atAll&n=1")).toBeNull();
    expect(placeIdFromArrivalHash("section-heading")).toBeNull();
  });
});

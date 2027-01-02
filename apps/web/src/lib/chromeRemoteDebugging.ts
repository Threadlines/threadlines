import type { ChromeBrowserId } from "@threadlines/contracts";

/** The page every browser's remote debugging switch lives on, in its own scheme. */
export const REMOTE_DEBUGGING_PAGE: Record<ChromeBrowserId, string> = {
  chrome: "chrome://inspect/#remote-debugging",
  "chrome-beta": "chrome://inspect/#remote-debugging",
  "chrome-canary": "chrome://inspect/#remote-debugging",
  brave: "brave://inspect/#remote-debugging",
  edge: "edge://inspect/#remote-debugging",
  custom: "chrome://inspect/#remote-debugging",
};

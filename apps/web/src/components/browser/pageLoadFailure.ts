import { isLoopbackHost } from "@threadlines/shared/preview";

/** Chromium's codes for a connection nothing answered, or that was cut before a page came. */
const NOT_ANSWERED = new Set([-7, -100, -101, -102, -104, -118, -324]);
const NAME_NOT_FOUND = new Set([-105, -137]);
const TIMED_OUT = new Set([-7, -118]);
const OFFLINE = -106;

/** Why a page didn't load and what to do about it, from Chromium's error code. */
export function describePageLoadFailure({ url, code }: { url: string; code: number }): string {
  if (NOT_ANSWERED.has(code) && isLoopbackUrl(url)) {
    return "Nothing is answering at this address. Start your local server, then try again.";
  }
  if (code === OFFLINE) {
    return "This computer is offline. Connect to the internet, then try again.";
  }
  if (NAME_NOT_FOUND.has(code)) {
    return "Couldn't find this site. Check the address and your internet connection, then try again.";
  }
  if (TIMED_OUT.has(code)) {
    return "The site took too long to answer. Try again in a moment.";
  }
  // Chromium keeps -200 to -299 for certificates.
  if (code <= -200 && code > -300) {
    return "This computer doesn't trust the site's security certificate, so Threadlines didn't open the page.";
  }
  return "Couldn't reach this site. Check the address, then try again.";
}

function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

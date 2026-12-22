/**
 * gh and glab check every saved sign-in online, and report a request that got
 * no answer the same way as a refused token. These say which hosts never
 * answered, so an offline computer isn't mistaken for a signed-out one.
 */

const REASON_LIMIT = 60;

/** Both are Go programs, which name the request that failed: `Get "https://…": dial tcp: …: no such host`. */
const FAILED_REQUEST_PATTERN = /(?:^|: )[a-z]+ "https?:\/\/[^"]*": /iu;

/** What to say when a CLI's error means the request got no answer, else null. */
export function failedRequestDetail(host: string, error: string): string | null {
  if (!FAILED_REQUEST_PATTERN.test(error)) return null;
  const reason = error.slice(error.lastIndexOf(": ") + 2).trim();
  return reason.length > 0 && reason.length <= REASON_LIMIT
    ? `Couldn't reach ${host} (${reason}).`
    : `Couldn't reach ${host}.`;
}

export function serverErrorDetail(host: string, httpStatus: string): string {
  return `${host} returned an error (HTTP ${httpStatus}).`;
}

/** Names the service or the host, whichever is known. */
export function tooSlowDetail(name: string): string {
  return `${name} took too long to answer.`;
}

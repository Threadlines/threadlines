/**
 * A site for display: `https://app.example.com` reads as app.example.com.
 * Any other scheme keeps it, so an http tab never reads like its https twin.
 */
export function originHost(origin: string): string {
  try {
    const url = new URL(origin);
    if (url.host.length === 0) return origin;
    return url.protocol === "https:" ? url.host : `${url.protocol}//${url.host}`;
  } catch {
    return origin;
  }
}

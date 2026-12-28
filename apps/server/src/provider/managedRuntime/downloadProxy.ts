/**
 * The proxy for Threadlines' own downloads and installs. Windows keeps its
 * proxy in the system settings, where Node and npm don't look, so the desktop
 * app reads it there and names it in `THREADLINES_SYSTEM_PROXY`. It is only
 * handed to downloads: agents and Git keep the environment they have, since
 * the addresses Windows leaves out of its proxy aren't known here.
 */
const PROXY_NAMES = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]);

/** What to add to `env` for a download. Nothing when it names a proxy itself; `NO_PROXY` still applies. */
export function downloadProxyEnv(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string>> {
  const proxy = env.THREADLINES_SYSTEM_PROXY;
  if (!proxy) return {};
  const named = Object.entries(env).some(
    ([name, value]) => value && PROXY_NAMES.has(name.toUpperCase()),
  );
  return named ? {} : { HTTPS_PROXY: proxy };
}

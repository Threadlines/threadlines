/**
 * Where an agent may take the browser without asking.
 *
 * Two ends enforce this and they must agree exactly: the renderer refuses an
 * agent's `navigate` before it happens, and the main process blocks the page's
 * own navigations after the fact. Two copies of "is this host allowed" would
 * eventually disagree, and the half that said yes would be the one that mattered.
 *
 * Everything here is pure and case-insensitive, and hostnames arrive in every
 * shape a URL can produce: `URL.hostname` keeps the brackets on an IPv6
 * literal, and users type capitals.
 */

/** `[::1]`, `::1`, and `EXAMPLE.com.` are normalised to the same bare host. */
function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
}

function parseIpv4Octets(hostname: string): readonly [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number.parseInt(part, 10);
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number];

function parseIpv6Segment(segment: string, allowIpv4Tail: boolean): number[] | null {
  if (segment === "") {
    return [];
  }
  const tokens = segment.split(":");
  const words: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (allowIpv4Tail && index === tokens.length - 1 && token.includes(".")) {
      const octets = parseIpv4Octets(token);
      if (octets === null) {
        return null;
      }
      words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(token)) {
      return null;
    }
    words.push(Number.parseInt(token, 16));
  }
  return words;
}

/**
 * Expands any valid IPv6 literal (compressed, full, or IPv4-embedded) into its
 * canonical 8 16-bit hextets so classification never depends on spelling.
 */
function parseIpv6Hextets(host: string): Ipv6Hextets | null {
  if (!host.includes(":")) {
    return null;
  }
  if (host.includes("::")) {
    const parts = host.split("::");
    if (parts.length !== 2) {
      return null;
    }
    const left = parseIpv6Segment(parts[0]!, false);
    const right = parseIpv6Segment(parts[1]!, true);
    if (left === null || right === null) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    return [...left, ...new Array<number>(missing).fill(0), ...right] as unknown as Ipv6Hextets;
  }
  const words = parseIpv6Segment(host, true);
  if (words === null || words.length !== 8) {
    return null;
  }
  return words as unknown as Ipv6Hextets;
}

function mappedIpv4Octets(hextets: Ipv6Hextets): readonly [number, number, number, number] | null {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return [hextets[6] >>> 8, hextets[6] & 0xff, hextets[7] >>> 8, hextets[7] & 0xff];
  }
  return null;
}

function isIpv6LoopbackHextets(hextets: Ipv6Hextets): boolean {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1
  ) {
    return true;
  }
  const mapped = mappedIpv4Octets(hextets);
  return mapped !== null && mapped[0] === 127;
}

function isCloudMetadataIpv4(octets: readonly [number, number, number, number]): boolean {
  const [first, second, third, fourth] = octets;
  return (
    first === 169 &&
    second === 254 &&
    ((third === 169 && fourth === 254) || (third === 170 && fourth === 2))
  );
}

/**
 * Cloud instance metadata addresses reachable on link-local or ULA ranges in
 * hosted VMs. Never treated as auto-approved local dev targets.
 */
function isCloudMetadataIpv6(hextets: Ipv6Hextets): boolean {
  if (
    hextets[0] === 0xfd00 &&
    hextets[1] === 0x0ec2 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 0x0254
  ) {
    return true;
  }
  const mapped = mappedIpv4Octets(hextets);
  return mapped !== null && isCloudMetadataIpv4(mapped);
}

function isPrivateIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  if (isCloudMetadataIpv4(octets)) {
    return false;
  }
  const [first, second] = octets;
  if (first === 10) return true; // RFC 1918
  if (first === 172 && second >= 16 && second <= 31) return true; // RFC 1918
  if (first === 192 && second === 168) return true; // RFC 1918
  if (first === 100 && second >= 64 && second <= 127) return true; // CGNAT / Tailscale
  if (first === 169 && second === 254) return true; // link-local (excluding IMDS above)
  return false;
}

/**
 * Whether a host names this machine's loopback interface (including RFC 6761
 * `*.localhost` names and `0.0.0.0`, which dev servers print as their listen
 * address). Narrower than `isPrivateNetworkHost`: excludes LAN, CGNAT, and
 * tailnet peers.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "") {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  const octets = parseIpv4Octets(host);
  if (octets !== null) {
    const [first, second, third, fourth] = octets;
    if (first === 127) return true;
    if (first === 0 && second === 0 && third === 0 && fourth === 0) return true;
    return false;
  }
  const hextets = parseIpv6Hextets(host);
  return hextets !== null && isIpv6LoopbackHextets(hextets);
}

/**
 * Whether a host is somewhere only this machine or this network can reach.
 *
 * These are the addresses the browser panel exists for -- a dev server, a
 * device on the LAN, a tailnet peer -- and asking permission to look at your
 * own localhost would make the guardrail noise rather than a guardrail.
 *
 * Deliberately conservative: anything not recognised here is treated as public
 * and needs approval. A false "public" costs one click; a false "private" is a
 * hole.
 */
export function isPrivateNetworkHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "") {
    return false;
  }
  if (isLoopbackHost(host)) {
    return true;
  }
  // mDNS names and tailnet names are LAN identity, not the public internet.
  if (host.endsWith(".local") || host.endsWith(".ts.net")) {
    return true;
  }

  const octets = parseIpv4Octets(host);
  if (octets !== null) {
    return isPrivateIpv4Octets(octets);
  }

  const hextets = parseIpv6Hextets(host);
  if (hextets === null || isCloudMetadataIpv6(hextets)) {
    return false;
  }
  const mapped = mappedIpv4Octets(hextets);
  if (mapped !== null) {
    return isPrivateIpv4Octets(mapped);
  }
  const first = hextets[0];
  if (first >= 0xfe80 && first <= 0xfebf) return true; // link-local
  if (first >= 0xfc00 && first <= 0xfdff) return true; // unique local
  return false;
}

/**
 * The form a host is remembered in once approved.
 *
 * Approval is deliberately exact-host, with one exception below. Allowing
 * arbitrary subdomains without a public-suffix-aware parser can turn an
 * approval for a tenant host such as `www.github.io` into approval for every
 * `*.github.io` site.
 */
export function browserApprovalKey(hostname: string): string {
  return normalizeHostname(hostname);
}

/**
 * Whether `www.example.com` and `example.com` are the same site, which on the
 * public web they are: most sites answer on one and redirect the other to it,
 * so approving one and prompting for the other reads as asking twice.
 *
 * Only the single fixed `www.` label, and only when the bare side has a dot of
 * its own -- so `www.example.com` never covers a lone label like `com`, and
 * nothing here covers arbitrary subdomains. The tenant concern above does not
 * apply: `www.github.io` <-> `github.io` grants the suffix's own apex, not any
 * other tenant.
 */
function isSameSiteWww(left: string, right: string): boolean {
  const [longer, shorter] = left.length > right.length ? [left, right] : [right, left];
  return longer === `www.${shorter}` && shorter.includes(".");
}

/**
 * Whether the browser may go to this host for this project.
 *
 * Exact-host by design, plus the `www.` equivalence above. A broader host
 * suffix is not necessarily one site: `github.io` and many other public
 * suffixes contain unrelated tenants.
 */
export function isBrowserHostApproved(hostname: string, approved: ReadonlyArray<string>): boolean {
  if (isPrivateNetworkHost(hostname)) {
    return true;
  }
  const key = browserApprovalKey(hostname);
  if (key === "") {
    return false;
  }
  return approved.some((entry) => {
    const approvedKey = browserApprovalKey(entry);
    return approvedKey !== "" && (key === approvedKey || isSameSiteWww(key, approvedKey));
  });
}

/**
 * The approval list with this host added, or the same list if it changes nothing.
 *
 * Returned unchanged rather than rebuilt so a redundant approval -- the user
 * typing a localhost address, or revisiting a site already allowed -- does not
 * write settings and does not grow the list.
 */
export function withBrowserApproval(
  approved: ReadonlyArray<string>,
  hostname: string,
): ReadonlyArray<string> {
  const key = browserApprovalKey(hostname);
  if (key === "" || isBrowserHostApproved(hostname, approved)) {
    return approved;
  }
  return [...approved, key];
}

/** How long `browser_wait_for` waits when the agent does not say. */
export const PREVIEW_WAIT_FOR_DEFAULT_MS = 10_000;
/**
 * The longest `browser_wait_for` may wait. The broker's deadline for the call
 * is built on top of this, so a wait can never outlive the tool call that is
 * waiting on it and keep the tab busy after the agent has moved on.
 */
export const PREVIEW_WAIT_FOR_MAX_MS = 60_000;

/**
 * The wait `browser_wait_for` actually performs. Both ends read it from here:
 * the desktop to bound its polling, the broker to set the call's deadline.
 */
export function normalizePreviewWaitForTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return PREVIEW_WAIT_FOR_DEFAULT_MS;
  }
  return Math.min(PREVIEW_WAIT_FOR_MAX_MS, Math.max(0, Math.round(timeoutMs)));
}

/**
 * The longest a page holds the keyboard for one agent action.
 *
 * Chromium sends a page's keystrokes to whatever has focus in the window, so
 * the renderer gives the page focus while an agent's keys go out and takes it
 * back after this at the latest. The desktop stops sending keys
 * PREVIEW_AGENT_KEYS_DEADLINE_MS into an action, sooner by enough to cover the
 * message between the two: no agent key arrives once the focus may be the
 * user's again.
 */
export const PREVIEW_AGENT_KEYBOARD_HOLD_MS = 1_000;
export const PREVIEW_AGENT_KEYS_DEADLINE_MS = PREVIEW_AGENT_KEYBOARD_HOLD_MS - 100;

/**
 * What one project's browser may reach without asking, on this computer.
 *
 * `allowAll` comes from the site policy ("Any site"); otherwise only private
 * addresses and the approved list are reachable, and anything else is a
 * question for the user.
 */
export interface BrowserSiteAccess {
  readonly allowAll: boolean;
  readonly approvedHosts: ReadonlyArray<string>;
  /** Certificates the user trusts for this project's pages; see `isBrowserCertificateTrusted`. */
  readonly trustedCertificates?: ReadonlyArray<BrowserTrustedCertificate> | undefined;
}

/**
 * A certificate the user chose to trust: a dev server on their own machine or
 * network that made its own. By host and certificate fingerprint, so another
 * certificate on the same host is asked about again.
 */
export interface BrowserTrustedCertificate {
  readonly host: string;
  /** As Electron reports it: `sha256/` and the base64 digest. */
  readonly fingerprint: string;
}

/** The access a project has, from the user's default and its own override. */
export function resolveBrowserSiteAccess(input: {
  readonly defaultPolicy: "ask" | "any";
  readonly projectPolicy: "ask" | "any" | undefined;
  readonly approvedHosts: ReadonlyArray<string>;
  readonly trustedCertificates?: ReadonlyArray<BrowserTrustedCertificate> | undefined;
}): BrowserSiteAccess {
  return {
    allowAll: (input.projectPolicy ?? input.defaultPolicy) === "any",
    approvedHosts: input.approvedHosts,
    trustedCertificates: input.trustedCertificates ?? [],
  };
}

/**
 * Whether a page may load from `hostname` despite a certificate the system
 * does not trust. Only on the user's own machine or network, where a
 * self-made certificate is normal; a public site with a bad certificate is
 * refused whatever the list says, since there it means something is wrong,
 * and the "Any site" policy does not change that.
 */
export function isBrowserCertificateTrusted(
  hostname: string,
  fingerprint: string,
  access: BrowserSiteAccess,
): boolean {
  if (!isPrivateNetworkHost(hostname)) {
    return false;
  }
  const host = normalizeHostname(hostname);
  return (access.trustedCertificates ?? []).some(
    (entry) => normalizeHostname(entry.host) === host && entry.fingerprint === fingerprint,
  );
}

/** The trusted list with this certificate added, or the same list if it is there already. */
export function withTrustedCertificate(
  trusted: ReadonlyArray<BrowserTrustedCertificate>,
  certificate: BrowserTrustedCertificate,
): ReadonlyArray<BrowserTrustedCertificate> {
  const host = normalizeHostname(certificate.host);
  if (
    host === "" ||
    trusted.some(
      (entry) =>
        normalizeHostname(entry.host) === host && entry.fingerprint === certificate.fingerprint,
    )
  ) {
    return trusted;
  }
  return [...trusted, { host, fingerprint: certificate.fingerprint }];
}

/** The trusted list without this certificate (or the same list, if it was not there). */
export function withoutTrustedCertificate(
  trusted: ReadonlyArray<BrowserTrustedCertificate>,
  certificate: BrowserTrustedCertificate,
): ReadonlyArray<BrowserTrustedCertificate> {
  const host = normalizeHostname(certificate.host);
  const next = trusted.filter(
    (entry) =>
      !(normalizeHostname(entry.host) === host && entry.fingerprint === certificate.fingerprint),
  );
  return next.length === trusted.length ? trusted : next;
}

/** Whether the browser may go to this host without asking. */
export function isBrowserHostAllowed(hostname: string, access: BrowserSiteAccess): boolean {
  return access.allowAll || isBrowserHostApproved(hostname, access.approvedHosts);
}

/** The approval list without this host (or the same list, if it was not there). */
export function withoutBrowserApproval(
  approved: ReadonlyArray<string>,
  hostname: string,
): ReadonlyArray<string> {
  const key = browserApprovalKey(hostname);
  const next = approved.filter((entry) => browserApprovalKey(entry) !== key);
  return next.length === approved.length ? approved : next;
}

/**
 * The `<webview>` `webpreferences` key naming the project a browser page
 * belongs to, as the page's scope (the project's own partition name).
 *
 * Several projects can share one partition when sign-ins are shared, and the
 * main process holds each page to its own project's sites and certificates
 * from the moment the page exists. The renderer sets it; `will-attach-webview`
 * reads it, checks it and takes it out before the page is created.
 */
export const PREVIEW_PROFILE_SCOPE_PREFERENCE = "threadlinesProfileScope";

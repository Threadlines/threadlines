import { describe, expect, it } from "vite-plus/test";

import {
  browserApprovalKey,
  isBrowserCertificateTrusted,
  isBrowserHostAllowed,
  isBrowserHostApproved,
  isLoopbackHost,
  isPrivateNetworkHost,
  resolveBrowserSiteAccess,
  withBrowserApproval,
  withoutTrustedCertificate,
  withTrustedCertificate,
} from "./preview.ts";

/**
 * This is the whole guardrail. A host wrongly called private, or an approval
 * entry that matches more than the site it names, is the difference between
 * "the agent asked first" and "the agent went wherever it liked".
 */
describe("isPrivateNetworkHost", () => {
  it("covers the addresses the preview panel exists for", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "app.localhost",
      "127.0.0.1",
      "127.1.2.3",
      // Dev servers print their listen address; browsers take it to mean here.
      "0.0.0.0",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "100.64.0.1",
      "100.127.255.255",
      "169.254.1.1",
      "printer.local",
      "laptop.tail1234.ts.net",
      "::1",
      "[::1]",
      "0::1",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
      "fe80::1",
      "fd12:3456::1",
    ]) {
      expect(isPrivateNetworkHost(host), `${host} should be private`).toBe(true);
    }
  });

  it("treats everything else as public, including near misses and cloud metadata", () => {
    for (const host of [
      "",
      "example.com",
      "127.0.0.1.example.com",
      "0.1.2.3",
      "9.255.255.255",
      "11.0.0.1",
      // Just outside RFC 1918: 172.15 and 172.32 are public space.
      "172.15.0.1",
      "172.32.0.1",
      "192.169.1.1",
      // Just outside CGNAT: 100.63 and 100.128 are public space.
      "100.63.255.255",
      "100.128.0.1",
      "169.253.1.1",
      // Cloud instance metadata endpoints must never be auto-approved.
      "169.254.169.254",
      "169.254.170.2",
      "fd00:ec2::254",
      "fd00:0ec2:0:0:0:0:0:0254",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "notlocal",
      "localhost.example.com",
      "2606:4700::1111",
      // fe7f and fec0 sit either side of link-local; fb and fe00 either side of ULA.
      "fe7f::1",
      "fec0::1",
      "fbff::1",
      "fe00::1",
      // Not an address at all, so not a private one.
      "999.0.0.1",
      "10.0.0",
    ]) {
      expect(isPrivateNetworkHost(host), `${host} should be public`).toBe(false);
    }
  });
});

describe("isLoopbackHost", () => {
  it("matches only loopback addresses and *.localhost", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "LOCALHOST.",
      "127.0.0.1",
      "127.5.6.7",
      "0.0.0.0",
      "::1",
      "[::1]",
      "0::1",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
      "0:0:0:0:0:ffff:7f00:0001",
    ]) {
      expect(isLoopbackHost(host), `${host} should be loopback`).toBe(true);
    }
    for (const host of [
      "192.168.1.20",
      "100.64.0.1",
      "169.254.169.254",
      "my-mac.local",
      "box.tail1234.ts.net",
      "example.com",
      "0.1.2.3",
    ]) {
      expect(isLoopbackHost(host), `${host} should not be loopback`).toBe(false);
    }
  });
});

describe("browserApprovalKey", () => {
  it("normalises the shapes one site arrives in", () => {
    expect(browserApprovalKey("WWW.Example.COM")).toBe("www.example.com");
    expect(browserApprovalKey("[2606:4700::1111]")).toBe("2606:4700::1111");
    expect(browserApprovalKey("www.www.example.com")).toBe("www.www.example.com");
    expect(browserApprovalKey("wwwexample.com")).toBe("wwwexample.com");
  });
});

describe("isBrowserHostApproved", () => {
  it("lets private addresses through with nothing approved", () => {
    expect(isBrowserHostApproved("localhost", [])).toBe(true);
    expect(isBrowserHostApproved("192.168.0.9", [])).toBe(true);
  });

  it("matches only the approved host, case-insensitively", () => {
    const approved = ["example.com"];
    expect(isBrowserHostApproved("example.com", approved)).toBe(true);
    expect(isBrowserHostApproved("EXAMPLE.com", approved)).toBe(true);
    expect(isBrowserHostApproved("docs.example.com", approved)).toBe(false);
  });

  it("treats www and the bare domain as one site, in both directions", () => {
    // Typing google.com lands on www.google.com via the site's own redirect;
    // prompting for it would read as asking permission for the page the user
    // just asked for.
    expect(isBrowserHostApproved("www.example.com", ["example.com"])).toBe(true);
    expect(isBrowserHostApproved("example.com", ["www.example.com"])).toBe(true);
    // Only the www label, nothing broader.
    expect(isBrowserHostApproved("docs.example.com", ["www.example.com"])).toBe(false);
    expect(isBrowserHostApproved("wwwexample.com", ["example.com"])).toBe(false);
    // www.com is a site of its own, not permission for the whole of .com.
    expect(isBrowserHostApproved("com", ["www.com"])).toBe(false);
  });

  it("refuses a host that merely ends with an approved one", () => {
    // The dot is what makes it a subdomain. Without it, approving example.com
    // would also approve notexample.com, which is how this kind of check is
    // usually got wrong.
    expect(isBrowserHostApproved("notexample.com", ["example.com"])).toBe(false);
    expect(isBrowserHostApproved("example.com.evil.test", ["example.com"])).toBe(false);
    expect(isBrowserHostApproved("example.org", ["example.com"])).toBe(false);
    expect(isBrowserHostApproved("example.com", [])).toBe(false);
    expect(isBrowserHostApproved("tenant.github.io", ["github.io"])).toBe(false);
    expect(isBrowserHostApproved("example.com", ["com"])).toBe(false);
  });
});

describe("withBrowserApproval", () => {
  it("adds a public host once and leaves the list alone otherwise", () => {
    const approved = withBrowserApproval([], "WWW.Example.com");
    expect(approved).toEqual(["www.example.com"]);
    // The same host is not written twice.
    expect(withBrowserApproval(approved, "www.example.com")).toBe(approved);
    // A subdomain is a distinct approval.
    expect(withBrowserApproval(approved, "docs.example.com")).toEqual([
      "www.example.com",
      "docs.example.com",
    ]);
    // Private hosts are always allowed and never need remembering.
    expect(withBrowserApproval(approved, "localhost")).toBe(approved);
  });
});

describe("resolveBrowserSiteAccess", () => {
  it("lets a project's own choice win over the default, either way", () => {
    const access = (defaultPolicy: "ask" | "any", projectPolicy: "ask" | "any" | undefined) =>
      resolveBrowserSiteAccess({
        defaultPolicy,
        projectPolicy,
        approvedHosts: ["docs.example.com"],
      });

    expect(isBrowserHostAllowed("news.example.org", access("any", undefined))).toBe(true);
    expect(isBrowserHostAllowed("news.example.org", access("any", "ask"))).toBe(false);
    expect(isBrowserHostAllowed("news.example.org", access("ask", "any"))).toBe(true);
    // Asking first still honours what was already allowed, and private hosts.
    expect(isBrowserHostAllowed("docs.example.com", access("ask", undefined))).toBe(true);
    expect(isBrowserHostAllowed("localhost", access("ask", "ask"))).toBe(true);
  });
});

describe("isBrowserCertificateTrusted", () => {
  const fingerprint = "sha256/QHiX/6L4pzA8W3GbW6cWbW9/S0lVcxlCbxoSyy9+XMg=";
  const access = (trusted: ReadonlyArray<{ host: string; fingerprint: string }>) =>
    resolveBrowserSiteAccess({
      defaultPolicy: "any",
      projectPolicy: undefined,
      approvedHosts: [],
      trustedCertificates: trusted,
    });

  it("trusts only the exact certificate the user accepted, on that host", () => {
    const trusted = access(withTrustedCertificate([], { host: "LocalHost", fingerprint }));

    expect(isBrowserCertificateTrusted("localhost", fingerprint, trusted)).toBe(true);
    // A new certificate on the same server is asked about again.
    expect(isBrowserCertificateTrusted("localhost", "sha256/other", trusted)).toBe(false);
    expect(isBrowserCertificateTrusted("192.168.1.20", fingerprint, trusted)).toBe(false);
    expect(
      isBrowserCertificateTrusted(
        "localhost",
        fingerprint,
        access(
          withoutTrustedCertificate(trusted.trustedCertificates ?? [], {
            host: "localhost",
            fingerprint,
          }),
        ),
      ),
    ).toBe(false);
  });

  it("never lets a public site past a bad certificate, even when listed and any site is allowed", () => {
    const listed = access([{ host: "example.com", fingerprint }]);

    expect(isBrowserCertificateTrusted("example.com", fingerprint, listed)).toBe(false);
  });
});

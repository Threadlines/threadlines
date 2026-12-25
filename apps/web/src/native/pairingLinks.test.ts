import { describe, expect, it } from "vitest";

import { inAppPairingTarget } from "./pairingLinks";

describe("inAppPairingTarget", () => {
  it("keeps a relay invite's path, query and fragment", () => {
    expect(
      inAppPairingTarget(
        "https://app.threadlines.dev/join?relay=https%3A%2F%2Frelay.example&hostId=h&invite=i#secret=s&key=k",
      ),
    ).toBe("/join?relay=https%3A%2F%2Frelay.example&hostId=h&invite=i#secret=s&key=k");
  });

  it("keeps a direct pairing link from a server", () => {
    expect(inAppPairingTarget("http://100.64.0.7:3773/pair#token=ABC123")).toBe(
      "/pair#token=ABC123",
    );
  });

  it("accepts a hosted link that carries its token in the fragment", () => {
    expect(
      inAppPairingTarget("https://app.threadlines.dev/?host=https%3A%2F%2Fpc.ts.net#token=T"),
    ).toBe("/?host=https%3A%2F%2Fpc.ts.net#token=T");
  });

  it("refuses what isn't a pairing link", () => {
    expect(inAppPairingTarget("https://example.com/somewhere")).toBeNull();
    expect(inAppPairingTarget("WIFI:S:home;T:WPA;P:secret;;")).toBeNull();
    expect(inAppPairingTarget("javascript:alert(1)//?token=x")).toBeNull();
    expect(inAppPairingTarget("not a url")).toBeNull();
  });
});

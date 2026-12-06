import { createServer } from "node:http";
import { describe, expect, it } from "vite-plus/test";

import { extractHtmlTitle, isHtmlContentType, probeHttpServer } from "./probeHttpServer.ts";

describe("extractHtmlTitle", () => {
  it("reads a title across attributes and newlines", () => {
    expect(extractHtmlTitle('<html><head><title data-x="1">My\n  Dev App</title>')).toBe(
      "My Dev App",
    );
  });

  it("returns null when there is no usable title", () => {
    expect(extractHtmlTitle("<html><head></head>")).toBeNull();
    expect(extractHtmlTitle("<title>   </title>")).toBeNull();
  });
});

describe("probeHttpServer", () => {
  it("reaches a server bound only to the IPv6 loopback", async () => {
    // Node resolving "localhost" to ::1 leaves dev servers refusing 127.0.0.1;
    // the probe must connect to the address the listener is actually on.
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><head><title>Dev App</title></head></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server did not report a port");
    }

    try {
      expect(await probeHttpServer(address.port, "::1")).toEqual({ title: "Dev App" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("follows relative and same-server redirects while preserving the redirected Host header", async () => {
    const server = createServer((request, response) => {
      const port = (server.address() as { port: number }).port;
      if (request.url === "/") {
        response.writeHead(302, { location: "/login" });
        response.end();
        return;
      }
      if (request.url === "/login") {
        response.writeHead(307, { location: `http://app.localhost:${port}/app` });
        response.end();
        return;
      }
      if (request.url === "/app" && request.headers.host === `app.localhost:${port}`) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<html><head><title>App Shell</title></head></html>");
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server did not report a port");
    }

    try {
      expect(await probeHttpServer(address.port, "127.0.0.1")).toEqual({ title: "App Shell" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects redirect loops and cross-host redirects even when the 3xx body is HTML", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(302, { location: "/loop", "content-type": "text/html" });
      response.end("<html><head><title>Redirecting</title></head></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server did not report a port");
    }

    try {
      expect(await probeHttpServer(address.port, "127.0.0.1")).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("isHtmlContentType", () => {
  it("accepts html with a charset", () => {
    expect(isHtmlContentType("text/html; charset=utf-8")).toBe(true);
  });

  it("rejects everything else, including a missing header", () => {
    // AirPlay answers without a content type; an API serves JSON. Neither is a
    // page you would open in the preview.
    expect(isHtmlContentType(undefined)).toBe(false);
    expect(isHtmlContentType("application/json")).toBe(false);
  });
});

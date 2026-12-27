import { spawn } from "node:child_process";
import { once } from "node:events";
import * as NodeNet from "node:net";
import { fileURLToPath } from "node:url";

import { expect, it } from "vite-plus/test";

// Only Node 26 and later would offer HTTP/2 without the fix.
it("does not offer HTTP/2 to the sites the server calls", async () => {
  // The first bytes of a TLS connection list the protocols the caller accepts.
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  const startup = new URL("./startupEnvironment.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(startup)}); await fetch("https://127.0.0.1:${port}").catch(() => {});`,
    ],
    { cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: "ignore" },
  );
  try {
    const [socket] = (await once(server, "connection")) as [NodeNet.Socket];
    const [hello] = (await once(socket, "data")) as [Buffer];
    socket.destroy();
    expect(hello.includes("http/1.1")).toBe(true);
    expect(hello.includes("\u0002h2")).toBe(false);
  } finally {
    child.kill();
    server.close();
  }
});

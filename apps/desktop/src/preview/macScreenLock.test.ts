import { assert, describe, it } from "vite-plus/test";

import { isSessionLocked } from "./macScreenLock.ts";

const session = (userId: number, locked: boolean) => `
    <dict>
      ${locked ? "<key>CGSSessionScreenIsLocked</key>\n      <true/>" : ""}
      <key>kCGSSessionOnConsoleKey</key>
      <true/>
      <key>kCGSSessionUserIDKey</key>
      <integer>${userId}</integer>
    </dict>`;
const registry = (...sessions: string[]) =>
  `<dict><key>IOConsoleUsers</key>\n  <array>${sessions.join("")}\n  </array><key>IOKitDiagnostics</key></dict>`;

describe("isSessionLocked", () => {
  it("reads this user's session, not another user's", () => {
    assert.isTrue(isSessionLocked(registry(session(502, true)), 502));
    assert.isFalse(isSessionLocked(registry(session(502, false)), 502));
    assert.isFalse(isSessionLocked(registry(session(501, true), session(502, false)), 502));
    assert.isFalse(isSessionLocked("", 502));
  });
});

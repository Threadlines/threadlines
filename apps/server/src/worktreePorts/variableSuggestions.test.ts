import { describe, expect, it } from "vite-plus/test";

import { suggestWorktreeVariables } from "./variableSuggestions.ts";

const suggest = (...files: string[]) =>
  Object.fromEntries(suggestWorktreeVariables(files).map(({ name, value }) => [name, value]));

describe("suggestWorktreeVariables", () => {
  it("gives each port its own token, and the addresses that use it the same one", () => {
    expect(
      suggest(`
# The app
PORT=3000
export API_PORT="4000" # the API
NEXT_PUBLIC_API_URL='http://localhost:4000/v1'
APP_URL=http://127.0.0.1:3000
ALSO_WEB_PORT=3000
`),
    ).toEqual({
      PORT: "{port}",
      API_PORT: "{port+1}",
      ALSO_WEB_PORT: "{port}",
      NEXT_PUBLIC_API_URL: "http://localhost:{port+1}/v1",
      APP_URL: "http://127.0.0.1:{port}",
    });
  });

  it("leaves shared services and anything that could be a secret alone", () => {
    expect(
      suggest(`
PORT=3000
DB_PORT=5432
REDIS_PORT=6379
SMTP_PORT=1025
DATABASE_URL=postgres://user:hunter2@localhost:5432/app
CALLBACK=http://user:hunter2@localhost:3000
WITH_KEY=http://localhost:3000/?key=hunter2
REMOTE=https://api.example.com:3000
ODDLY_WRITTEN=http://localhost:03000
NO_PORT=00
WITHOUT_ONE=https://localhost/hunter2
API_KEY=3000
THREADLINES_PORT=3000
`),
    ).toEqual({ PORT: "{port}" });
  });

  it("lets the first file that has a variable decide", () => {
    expect(suggest("WEB_PORT=3000", "WEB_PORT=\nAPI_PORT=3000")).toEqual({
      WEB_PORT: "{port}",
      API_PORT: "{port}",
    });
    expect(suggest("", "nothing here")).toEqual({});
  });
});

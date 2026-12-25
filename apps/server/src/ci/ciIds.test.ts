import { CiId } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { ciIdFromName, ciIdFromUuid } from "./ciIds.ts";

const isCiId = Schema.is(CiId);

it("turns the ids other hosts use into the number the page expects, the same one every time", () => {
  const uuid = "{8f0a4bd2-3f8b-4f7e-9a53-1f0a5d6c7e8f}";
  const ids = [ciIdFromUuid(uuid), ciIdFromName("build.yml"), ciIdFromName("release.yml")];
  expect(ids.every(isCiId)).toBe(true);
  expect(new Set(ids).size).toBe(3);
  expect(ciIdFromUuid(uuid.slice(1, -1).toUpperCase())).toBe(ids[0]);
  expect(ciIdFromUuid("not-a-uuid")).toBeNull();
});

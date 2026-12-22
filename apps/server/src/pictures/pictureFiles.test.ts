import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { expect, it, onTestFinished } from "vite-plus/test";

import { testPng } from "../testUtils/pictures.ts";
import {
  findPictureFile,
  picturesDirOf,
  pictureToStore,
  readPictureFile,
  writePictureFile,
} from "./pictureFiles.ts";

const attachmentsFolder = async () => {
  const folder = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "picture-files-"));
  onTestFinished(() => NodeFs.rm(folder, { recursive: true, force: true }));
  return folder;
};

it("keeps a picture's exact bytes in one file, however often it comes", async () => {
  const folder = await attachmentsFolder();
  const bytes = testPng(1);
  const picture = pictureToStore("thread-a", bytes.toString("base64"))!;
  expect(picture.ref).toMatchObject({ media_type: "image/png", size: bytes.length, width: 20 });

  await Promise.all([writePictureFile(folder, picture), writePictureFile(folder, picture)]);
  await writePictureFile(folder, picture);

  expect(await readPictureFile(folder, picture.ref.id)).toEqual(bytes);
  expect(await NodeFs.readdir(NodePath.join(picturesDirOf(folder), "thread-a"))).toHaveLength(1);
});

it("fails when the file that has the picture's name holds something else", async () => {
  const folder = await attachmentsFolder();
  const picture = pictureToStore("thread-a", testPng(1).toString("base64"))!;
  await writePictureFile(folder, picture);
  const file = (await findPictureFile(folder, picture.ref.id))!;
  await NodeFs.truncate(file, 100);

  await expect(writePictureFile(folder, picture)).rejects.toThrow();
});

it("leaves small pictures, other formats and unusual base64 in the step", () => {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(20_000)}</svg>`);
  expect(pictureToStore("thread-a", testPng(1, 1024).toString("base64"))).toBeNull();
  expect(pictureToStore("thread-a", svg.toString("base64"))).toBeNull();
  // Decodes, but would come back with different padding.
  expect(
    pictureToStore("thread-a", testPng(1, 16_000).toString("base64").replace(/=+$/u, "")),
  ).toBeNull();
});

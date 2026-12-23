// Turns a clip take (story-clips.ts) into what "What's new" plays: a silent
// 1280x720 MP4 and its WebP poster, in the marketing site's public folder.
//
//   node encode-clip.ts <take> <version>/<name> --speed=1.5 --poster=<mark>[+seconds]
//
// It also writes a sheet of six frames next to the take. Look at it before
// committing the clip: nothing personal, and nothing left over from a hover.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { root } from "./engine.ts";

const args = process.argv.slice(2);
const [take, target] = args.filter((arg) => !arg.startsWith("--"));
const option = (name: string) =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const speed = Number(option("speed") ?? 1);
const poster = /^([\w-]+?)(?:([+-][\d.]+))?$/.exec(option("poster") ?? "");
if (!take || !target || !(speed > 0) || !poster) {
  throw new Error(
    "node encode-clip.ts <take> <version>/<name> --speed=1.5 --poster=<mark>[+seconds]",
  );
}

const takeDir = path.join("/tmp/rooms-promo/takes", take);
const out = path.join(root, "apps/marketing/public/changelog", target);
const sharp = createRequire(path.join(root, "apps/marketing/package.json"))("sharp");
const run = (command: string, input: ReadonlyArray<string>) =>
  execFileSync(command, [...input], { stdio: ["ignore", "pipe", "inherit"] }).toString();
const ffmpeg = (...input: string[]) =>
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...input]);

run("python3", [path.join(import.meta.dirname, "encode-take.py"), takeDir]);
const master = path.join(takeDir, "take.mp4");
fs.mkdirSync(path.dirname(out), { recursive: true });
ffmpeg(
  ...["-i", master, "-an", "-map_metadata", "-1"],
  ...["-vf", `setpts=PTS/${speed},fps=30,scale=1280:720:flags=lanczos,format=yuv420p`],
  ...["-c:v", "libx264", "-preset", "veryslow", "-crf", "27", "-movflags", "+faststart"],
  `${out}.mp4`,
);

const { marks } = JSON.parse(fs.readFileSync(path.join(takeDir, "take.json"), "utf8"));
const mark = marks.find(({ name }: { name: string }) => name === poster[1]);
if (!mark) throw new Error(`No mark ${poster[1]} in the take.`);
const still = path.join(takeDir, "poster.png");
ffmpeg("-ss", String(mark.at + Number(poster[2] ?? 0)), "-i", master, "-frames:v", "1", still);
await sharp(still).resize(1280, 720).webp({ quality: 80 }).toFile(`${out}.webp`);

const seconds = Number(
  run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    `${out}.mp4`,
  ]),
);
const sheet = path.join(takeDir, "sheet.png");
ffmpeg(
  "-i",
  `${out}.mp4`,
  "-vf",
  `fps=6/${seconds},scale=640:-1,tile=2x3`,
  "-frames:v",
  "1",
  sheet,
);
const kb = (file: string) => Math.round(fs.statSync(file).size / 1024);
console.log(
  `${target}: ${seconds.toFixed(1)} s, ${kb(`${out}.mp4`)} KB, poster ${kb(`${out}.webp`)} KB. Check ${sheet}`,
);

import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";

import {
  ProjectFaviconResolver,
  type ProjectFaviconResolverShape,
} from "../Services/ProjectFaviconResolver.ts";

const FAVICON_CACHE_CAPACITY = 64;
const FAVICON_FOUND_TTL = Duration.seconds(30);
const FAVICON_MISSING_TTL = Duration.seconds(60);

// Well-known favicon paths checked in order.
const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "public/apple-touch-icon.png",
  "apps/web/public/favicon.svg",
  "apps/web/public/favicon.ico",
  "apps/web/public/favicon.png",
  "apps/web/public/apple-touch-icon.png",
  "apps/desktop/resources/icon.png",
  "apps/marketing/public/favicon.svg",
  "apps/marketing/public/favicon.ico",
  "apps/marketing/public/favicon.png",
  "apps/marketing/public/apple-touch-icon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  ".idea/icon.svg",
] as const;

// Files that may contain a <link rel="icon"> or icon metadata declaration.
const ICON_SOURCE_FILES = [
  "index.html",
  "public/index.html",
  "apps/web/index.html",
  "apps/marketing/index.html",
  "app/routes/__root.tsx",
  "src/routes/__root.tsx",
  "app/root.tsx",
  "src/root.tsx",
  "src/index.html",
] as const;

// Matches <link ...> tags or object-like icon metadata where rel/href can appear in any order.
const LINK_ICON_HTML_RE =
  /<link\b(?=[^>]*\brel=["'](?:icon|shortcut icon)["'])(?=[^>]*\bhref=["']([^"'?]+))[^>]*>/i;
const LINK_ICON_OBJ_RE =
  /(?=[^}]*\brel\s*:\s*["'](?:icon|shortcut icon)["'])(?=[^}]*\bhref\s*:\s*["']([^"'?]+))[^}]*/i;

function extractIconHref(source: string): string | null {
  const htmlMatch = source.match(LINK_ICON_HTML_RE);
  if (htmlMatch?.[1]) return htmlMatch[1];
  const objMatch = source.match(LINK_ICON_OBJ_RE);
  if (objMatch?.[1]) return objMatch[1];
  return null;
}

export const makeProjectFaviconResolver = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolveIconHref = (projectCwd: string, href: string): string[] => {
    const clean = href.replace(/^\//, "");
    return [path.join(projectCwd, "public", clean), path.join(projectCwd, clean)];
  };

  const isPathWithinProject = (projectCwd: string, candidatePath: string): boolean => {
    const relative = path.relative(path.resolve(projectCwd), path.resolve(candidatePath));
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const findExistingFile = Effect.fn("ProjectFaviconResolver.findExistingFile")(function* (
    projectCwd: string,
    candidates: ReadonlyArray<string>,
  ): Effect.fn.Return<string | null> {
    const validCandidates = candidates.filter((candidate) =>
      isPathWithinProject(projectCwd, candidate),
    );
    if (validCandidates.length === 0) {
      return null;
    }
    const results = yield* Effect.forEach(
      validCandidates,
      (candidate) =>
        fileSystem.stat(candidate).pipe(
          Effect.map((stats) => (stats.type === "File" ? candidate : null)),
          Effect.catch(() => Effect.succeed(null)),
        ),
      { concurrency: 16 },
    );
    return results.find((match) => match !== null) ?? null;
  });

  const resolvePathUncached = Effect.fn("ProjectFaviconResolver.resolvePathUncached")(function* (
    cwd: string,
  ): Effect.fn.Return<string | null> {
    const directMatch = yield* findExistingFile(
      cwd,
      FAVICON_CANDIDATES.map((candidate) => path.join(cwd, candidate)),
    );
    if (directMatch) {
      return directMatch;
    }

    const sources = yield* Effect.forEach(
      ICON_SOURCE_FILES,
      (sourceFile) =>
        fileSystem
          .readFileString(path.join(cwd, sourceFile))
          .pipe(Effect.catch(() => Effect.succeed(null))),
      { concurrency: 9 },
    );
    for (const source of sources) {
      if (!source) {
        continue;
      }
      const href = extractIconHref(source);
      if (!href) {
        continue;
      }
      const existing = yield* findExistingFile(cwd, resolveIconHref(cwd, href));
      if (existing) {
        return existing;
      }
    }

    return null;
  });

  const resolvedPathCache = yield* Cache.makeWith(resolvePathUncached, {
    capacity: FAVICON_CACHE_CAPACITY,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value !== null ? FAVICON_FOUND_TTL : FAVICON_MISSING_TTL,
  });

  const resolvePath: ProjectFaviconResolverShape["resolvePath"] = Effect.fn(
    "ProjectFaviconResolver.resolvePath",
  )(function* (cwd: string): Effect.fn.Return<string | null> {
    const cacheKey = process.platform === "win32" ? normalizeFilesystemPathForComparison(cwd) : cwd;
    const cached = yield* Cache.get(resolvedPathCache, cacheKey);
    if (cached === null) {
      return null;
    }
    const stats = yield* fileSystem.stat(cached).pipe(Effect.catch(() => Effect.succeed(null)));
    if (stats?.type === "File") {
      return cached;
    }
    yield* Cache.invalidate(resolvedPathCache, cacheKey);
    return yield* Cache.get(resolvedPathCache, cacheKey);
  });

  return {
    resolvePath,
  } satisfies ProjectFaviconResolverShape;
});

export const ProjectFaviconResolverLive = Layer.effect(
  ProjectFaviconResolver,
  makeProjectFaviconResolver,
);

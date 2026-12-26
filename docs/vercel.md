# Vercel Projects

This repository is connected to multiple Vercel projects. Keep their project
roots separate so unrelated commits do not trigger the marketing site build.

## `threadlines-app`

- Root Directory: repository root
- Config: `vercel.json`
- Purpose: hosted app shell for `app.threadlines.dev`
- Every address falls back to `index.html` except `/assets/`. A tab opened
  before a deploy asks for build files the deploy replaced; a 404 lets it see
  it is out of date and reload (`apps/web/src/staleBuild.ts`), where the app
  page in their place would fail as code with the wrong type.
- Browsers keep files under `/assets/` for a year without asking again. Their
  names carry a hash of their contents, so a changed file has a new name. The
  rule sits after `"handle": "hit"` in `routes`, which only runs for files that
  exist. A `headers` rule would also apply to the 404 for a missing file, and a
  browser would then remember that file as missing for a year. `routes` can't be
  combined with `headers` or `rewrites`, so those are written as `routes` too.

## `threadlines`

- Root Directory: `apps/marketing`
- Config: `apps/marketing/vercel.json`
- Purpose: marketing site for `threadlines.dev` and `www.threadlines.dev`
- Build and Deployment setting: enable the Root Directory `Skip deployment`
  switch so Vercel skips this project when commits do not affect
  `apps/marketing` or its workspace dependencies. Vercel treats a change to
  any file outside a workspace package as a change to every project, which is
  why `docs/` is a workspace package (`@threadlines/docs`, nothing depends on
  it): docs-only commits would otherwise rebuild the marketing site. Root
  files and `.github/` still count as global.
- Production builds hide changelog entries newer than the latest published
  GitHub release; the release workflow redeploys this project once a stable
  release publishes (see `docs/release.md`).

The marketing project should not use the root `vercel.json`; that file is
intentionally configured for the hosted app shell.

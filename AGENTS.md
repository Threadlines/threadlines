# Threadlines

## Safety rules

1. Never kill processes by name or pattern (`pkill -f`, `killall node`, `taskkill /IM node.exe`). Kill only a PID you spawned.
2. Never start a server against, write to, or clean up `~/.threadlines/userdata` (the developer's live install).
3. Never bypass a permission, sandbox, or hook denial, or fabricate developer approval.
4. Never discard other uncommitted changes or pop a git stash you did not create (all worktrees share one stash).
5. For direct `claude` runs, point `CLAUDE_CONFIG_DIR` at a temp folder unless testing real sign-in, and never put a kill timeout on a real Claude sign-in run (killing a token renewal signs the developer out).

## Toolchain and shipping

- Run repo tasks with `vp` (`vp fmt`, `vp lint <path>`, `vp run -w lint:all`, `vp run typecheck`, `vp run --cache '<pkg>#test' <filter>`, `vp run --cache '@threadlines/web#test:browser' <filters>`). Never run `bun test` or cache scripts with side effects.
- Search `.repos/effect` explicitly for Effect 4 APIs (root searches skip hidden folders).
- Never open a PR unless asked, and never add AI attribution trailers (`Co-Authored-By`, "Generated with", model names) to commits or PRs.
- Before building or polishing user-facing UI, read `docs/design/design-language.md` and `docs/design/polish-checklist.md`.

## Tests

- Use `vp run --no-cache` for custom env vars, Node changes, live tests, benchmarks, screenshots and flake checks.
- When memory is tight, set `THREADLINES_BROWSER_LOW_MEMORY=1` for local browser tests. They start more slowly and use less RAM.
- Add a test for new behavior someone would notice, or for a bug that really happened. For renames, refactors, copy and style changes, just update the tests that exist.
- Write one test per behavior, as a case in an existing test when one fits. Skip inputs that take the same path, and tests that only repeat the code or check mocks.
- Always cover failures that would lose data, expose secrets or get around permissions.
- Never weaken a test to make it pass. If its expectation is out of date, change it and say so in your report. Suggest removing low-value tests, but don't delete them unasked.

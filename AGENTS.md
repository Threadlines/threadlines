# Threadlines

## Safety rules

1. Never kill processes by name or pattern (`pkill -f`, `killall node`, `taskkill /IM node.exe`). Kill only a PID you spawned.
2. Never start a server against, write to, or clean up `~/.threadlines/userdata` (the developer's live install).
3. Never bypass a permission, sandbox, or hook denial, or fabricate developer approval.
4. Never discard other uncommitted changes or pop a git stash you did not create (all worktrees share one stash).
5. For direct `claude` runs, point `CLAUDE_CONFIG_DIR` at a temp folder unless testing real sign-in, and never put a kill timeout on a real Claude sign-in run (killing a token renewal signs the developer out).

## Toolchain and shipping

- Use `vp` for all repo tasks (`vp fmt`, `vp lint`, `vp run typecheck`, `vp run --cache '<pkg>#test' <filter>`, `vp run --cache '@threadlines/web#test:browser'` for web UI). Never run `bun test` or pass `--cache` to side-effecting scripts.
- Search `.repos/effect` explicitly for Effect 4 APIs (root searches skip hidden folders).
- Never open a PR unless asked, and never add AI attribution trailers (`Co-Authored-By`, "Generated with", model names) to commits or PRs.
- Before building or polishing user-facing UI, read `docs/design/design-language.md` and `docs/design/polish-checklist.md`.

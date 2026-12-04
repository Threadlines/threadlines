# Assistants: deferred OpenAI directory submission notes

Status: Steps 1-5, Other computers, stuck-door fix, marketing pages, `Threadlines/cursor-plugin`, `ASSISTANT_REVIEW_CODE`, and the demo computer (`docker/demo/`, `scripts/demo-computer/`) are shipped. Only the deferred OpenAI directory submission (decided Nov 2: Cursor and Anthropic first, OpenAI later) and two optional CLI commands remain.

## OpenAI directory submission checklist

- **Domain challenge:** add `OPENAI_APPS_CHALLENGE` env var on the relay worker, served as plain text at `/.well-known/openai-apps-challenge` on `connect.threadlines.dev` (404 when unset).
- **Package and assets:** build OpenAI ZIP from `Threadlines/cursor-plugin` plus listing metadata, logo, demo video recorded on the demo computer with real ChatGPT, and 5 positive + 3 negative test cases run against the demo computer.
- **Reviewer access:** requires a non-expiring test account at Work access with sample data (no MFA, one-use codes, or magic links); uses `ASSISTANT_REVIEW_CODE` + `THREADLINES_ASSISTANT_REVIEW_COMPUTER=1` on the demo computer.
- **Publishing owner:** Wilfredo Leon (`support@threadlines.dev`, Florida law in terms). Stable release must be live before public directory listing.
- **Certificate watch:** verify Vercel issues per-name TLS certificates for `www`, `app`, and `nightly.app` after DNS moved to Cloudflare (`nightly.app` renews Dec 22; `*.threadlines.dev` expires Jan 8, 2027).
- **Optional CLI follow-ups:** `threadlines inbox` and `threadlines thread changes`.

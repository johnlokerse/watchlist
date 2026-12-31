# Agent Notes — Watchlist

## Dev commands

- `npm run dev` — starts **both** Vite (frontend) and Express backend concurrently. Backend runs on `tsx watch` with `.env` loaded.
- `npm run dev:server` — backend only (`tsx watch --env-file .env server/index.ts`).
- `npm run dev:server:test` — test backend with stubbed Copilot SDK (`--env-file .env.test`).
- `npm run build` — `tsc -b && vite build`. Uses TypeScript project references.
- `npm run lint` — `eslint .` (ignores `dist`).
- `npm run check` — full static check: `lint` + `check:dead-code` (knip: unused files/exports/deps) + `check:duplication` (jscpd) + `build`. Runs in CI via `.github/workflows/lint.yml`.
- When removing a feature, delete its files, exports, and dependencies in the same change — knip fails CI on leftovers.
- `npm run test` — Playwright E2E (headless). `test:ui` / `test:headed` for interactive.
- `npm run test:unit` — server unit tests with `node:test`, using the in-memory database from `.env.test`.

## Environment

- `.env` is used for dev/runtime secrets. `GH_TOKEN` is required for the Copilot SDK chat feature; without it the server hard-exits on startup.
- Configure the TMDB v4 read token in the app Settings; it is not a build-time env var.
- Set `TMDB_LOG=1` to log only the path of real upstream TMDB calls; URLs and tokens are never logged.
- `.env.test` sets `TEST_DB_PATH=:memory:` so Playwright and unit tests use an in-memory SQLite DB.

## Architecture

- `src/` — Vite + React 19 + TypeScript frontend. Entry `src/main.tsx`.
- `server/` — Express backend. `server/index.ts` is the production app; `server/test-server.ts` is the Copilot-stubbed version used by Playwright.
- `data/` — SQLite database file (`movie-tracker.db`). Auto-created on first run. Gitignored.
- Database: `better-sqlite3` with WAL mode enabled. Tables auto-created in `server/db.ts`, including `tmdb_cache` for raw TMDB JSON responses.
- Every server-side TMDB call goes through `server/tmdb.ts`; `server/tmdb-cache.ts` provides canonical keys, TTLs, request coalescing and stale fallback. The cache is cleared when the TMDB token changes and purged at startup and daily.
- TypeScript: project references. `tsconfig.app.json` covers `src/`, `tsconfig.node.json` covers `vite.config.ts` + `playwright.config.ts`, `server/tsconfig.json` covers `server/` (all `noEmit`; `tsc -b` type-checks everything).

## Vite proxy

- `/api` → `http://localhost:3001` (Express backend).
- SSE responses disable Nagle's algorithm for low-latency streaming.

## Copilot SDK

- The Express server initializes a `CopilotClient` on boot and calls `client.start()`.
- If the GH CLI or `gh-copilot` extension is missing, the server logs an error and exits with code 1.
- Session data is persisted to `~/.copilot/watchlist-sessions` (override with `WATCHLIST_COPILOT_CONFIG_DIR`).
- Chat endpoints stream via SSE; episode recap is a separate one-off session using Claude Sonnet 4.6.

## Build / deploy

- `Dockerfile` is multi-stage: builder compiles native deps (`better-sqlite3`) and Vite assets; runtime stage installs `gh` CLI and starts the server with `tsx`.
- GHCR publishing is handled by `.github/workflows/docker-publish.yml` for `vX.Y.Z` tags only. It publishes `ghcr.io/johnlokerse/watchlist:X.Y.Z` and `latest` for linux/amd64 and linux/arm64.
- In production (`NODE_ENV=production`), Express serves the built frontend from `dist/` and falls back to `index.html` for SPA routing.

## Versioning

- After making changes, bump the version in **both** `package.json` (`"version"`) and `Dockerfile` (`ARG APP_VERSION`). Keep them in sync.
- Releases are triggered by pushing a `vX.Y.Z` tag matching the `package.json` version. The CI workflow passes the tag as `APP_VERSION` to the Docker build.

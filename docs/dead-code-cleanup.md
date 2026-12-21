# Dead code clean-up

Version 2.1.1, December 2026. Branch `cleanup`.

`npm run check:dead-code` (knip) and ESLint were already clean before this work. They only see unused files, exports, dependencies and local variables, so this clean-up looked for what they miss: unused object members, props no caller passes, branches that can never run, CSS without markup and API data nobody reads.

Something was removed only if it could not run, or if nothing read its result. No user-visible behaviour should change.

## Removed

### Server

| What | Where | Why it was dead |
|---|---|---|
| `getSetting` prepared statement | `server/db.ts` | Never executed; only `getSettings()` is used |

### Data and hooks

| What | Where | Why it was dead |
|---|---|---|
| `images` in the TMDB movie detail request, plus `TMDBImage`, `TMDBImagesResponse` and `TMDBMovieDetail.images` | `src/api/tmdb.ts`, `src/api/types.ts` | Downloaded with every movie detail page, never read |
| `status` parameter of `useWatchedItems` | `src/db/hooks.ts` | No caller passes it. The `?status=` filter on the API itself stays |
| `library` parameter of `createSession` | `src/hooks/useChat.ts`, `CopilotChat.tsx` | Always `[]`, and the server ignores it: it reads the library from SQLite |
| `modelOverride` parameter of `initSession` | `CopilotChat.tsx` | Never passed |
| `clearMessages` | `src/hooks/useChat.ts` | Returned but never used |
| `dismiss` on the toast API | `src/hooks/useToast.ts`, `ToastProvider.tsx` | Never called |
| `source` on `ReleaseTimelineEvent` | `src/utils/releaseTimeline.ts` | Always `'tmdb'`, never read |

### Components

| What | Where | Why it was dead |
|---|---|---|
| `readonly` prop and its render branch | `RatingStars.tsx` | Never passed |
| `size` prop | `RatingStars.tsx` | The only caller used `sm`, so the 28px size never rendered. Now fixed at 24px |
| `progressLabel` prop and badge | `ListRow.tsx` | Never passed; progress uses `trailing`. The same prop on `Card` is in use and stays |
| `separated` item option and divider | `Menu.tsx` | Never set |
| `align` prop | `Menu.tsx` | `end` was never used; menus always open from the left |
| `disabled` prop and styles | `Toggle.tsx` | Never passed |
| `htmlFor` prop and `<label>` variant of `Row` | `SettingsPage.tsx` | Never passed |
| `plain` and `destructive-tinted` variants, `sm` size | `buttonStyles.ts` | No button uses them |

### CSS

| What | Where |
|---|---|
| `.app-panel-soft`, including its OLED override | `src/index.css` |
| `.control-surface` | `src/index.css` |
| `.discover-spotlight-fade` | `src/index.css` |
| `--safe-area-left` | `src/index.css` |

### Tests

| What | Where | Why it was dead |
|---|---|---|
| Export of `movieDetail302946` and its comment | `tests/helpers/mock-tmdb.ts` | Only used inside the file |

`DESIGN.md` no longer describes the removed variants, classes and options. Two older leftovers in the same lines went too: a `Button` component and `menuitemradio` menu items, neither of which exists.

## Kept on purpose

These look unused in a scan, but are not dead or need a decision first.

| What | Why it stays |
|---|---|
| `POST /api/migrate` | The app never calls it. It was meant for a one-time Dexie import, but the tests use it to restore exports and others may call it |
| `dropped` status | Not selectable in the app, but it can arrive through JSON import and the MCP tools |
| MCP tools and REST filters without a caller in `src/` | Used by external clients |
| Unread fields in API response types | They describe what TMDB and the server return |
| Defaults no caller overrides (`maxPreview`, `desktopWidth`, `useDebounce` delay) | The default value itself is in use |
| `public/vite.svg` | Unreferenced Vite template logo; a file rather than code |
| `images/NobodySequel.gif` and `.mp4` | Unreferenced and identical to the copies in `docs/assets/`; about 7 MB |

## Checks

- ESLint, knip, jscpd, type-check and build pass.
- Playwright: 184 of 186 tests passed in the full run.
- The two failures also occur without these changes. Repeated 12 times each, they failed 16 of 24 runs on the original code and 14 of 24 on this branch:
  - `detail-movie.spec.ts`: "changing status dropdown updates status via API"
  - `episode-recap.spec.ts`: "re-enabling Episode Recap shows the recap button again"
- Both appear to be timing problems in the tests: they carry on before the change has been saved. CI retries failed tests twice, which can hide this.

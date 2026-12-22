# Dead Code Cleanup

This document describes the dead code removed in the `cleanup` branch.

## Overview

A systematic analysis of the codebase identified exports that were only used within their own defining file and never imported by any other module. These unnecessary `export` keywords were removed to tighten the module boundaries and reduce the public API surface.

No functional code was deleted — all removals were `export` keyword removals on symbols that remain fully used internally.

## Changes by File

### `src/utils/confetti.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `ConfettiEngine` | interface | Only used as return type of `createConfettiEngine` within the same file. `ConfettiProvider.tsx` uses `ReturnType<typeof createConfettiEngine>` instead of importing the interface. |
| `confettiPalette` | function | Only called internally by `createConfettiEngine` (line 122). Never imported elsewhere. |

### `src/utils/image.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `PosterSize` | type | Only used as parameter type for `posterUrl` within the same file. |
| `BackdropSize` | type | Only used as parameter type for `backdropUrl` within the same file. |
| `ProfileSize` | type | Only used as parameter type for `profileUrl` within the same file. |
| `LogoSize` | type | Only used as parameter type for `logoUrl` within the same file. |

### `src/utils/platform.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `isIOS` | function | Only called internally by `isIOSStandalone`. Never imported elsewhere. |
| `isStandalonePWA` | function | Only called internally by `isIOSStandalone`. Never imported elsewhere. |

### `src/utils/insights.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `BucketMovie` | interface | Only referenced internally as element type of `Bucket.movies`. |
| `BucketSeries` | interface | Only referenced internally as element type of `Bucket.series`. |
| `bucketStart` | function | Only called internally by `buildBuckets`. Never imported elsewhere. |

### `src/hooks/useSettings.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `AppSettings` | interface | Only used within the same file. Consumers destructure the return value of `useSettings()` without naming the type. `CoverSize` remains exported as it is imported independently by several components. |

### `src/hooks/useToast.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `ToastApi` | interface | Only used within the same file as the type of `ToastContext` and return type of `useToast`. `ToastProvider.tsx` imports `ToastContext` and `ToastOptions` but never `ToastApi` directly. |

### `src/db/models.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `InsightLogEvent` | interface | Only referenced internally as element type of `InsightsData.log`. |
| `InsightEpisodeEvent` | interface | Only referenced internally as element type of `InsightsData.episodes`. |

### `server/db.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `WatchedItemRow` | interface | Only used internally for type-casting database query results. Never imported by other server modules. |
| `WatchLogRow` | interface | Only used internally for type-casting database query results. Never imported by other server modules. |
| `SeriesProgressRow` | interface | Only used internally for type-casting database query results. Never imported by other server modules. |

### `server/tmdb.ts`
| Symbol | Kind | Reason |
|--------|------|--------|
| `TmdbApiResponse` | interface | Only used as the default type parameter for `tmdbFetchJson`. No caller references it directly. |
| `getTmdbApiToken` | function | Only called internally by `tmdbFetchJson` and `handleTmdbProxy`. Never imported elsewhere. |
| `createTmdbUrl` | function | Only called internally by `tmdbFetchJson`. Never imported elsewhere. |

## Symbols Intentionally Kept Exported

These were flagged during analysis but retained because they appear in the public type signatures of exported functions that are imported by other modules:

| Symbol | File | Reason |
|--------|------|--------|
| `TmdbTokenMissingError` | `server/tmdb.ts` | Appears in the type predicate of `isTmdbTokenMissingError`, which is imported by `server/mcp-server.ts`. |
| `ToastOptions` | `src/hooks/useToast.ts` | Imported directly by `ToastProvider.tsx`. |
| `CoverSize` | `src/hooks/useSettings.ts` | Imported directly by multiple components (`CardGrid`, `ScrollRow`, `ViewToggle`, etc.). |
| `Bucket`, `Granularity`, `InsightRange` | `src/utils/insights.ts` | Imported directly by `ActivityChart.tsx` and `InsightsPage.tsx`. |
| `InsightsData` | `src/db/models.ts` | Imported directly by `src/db/hooks.ts` and `src/utils/insights.ts`. |
| All `TMDB*` types | `src/api/types.ts` | Referenced within the same file by `TMDBMovieDetail` and `TMDBSeriesDetail`, which are imported elsewhere. |

## Verification

- `npx tsc -b` — passes with no errors
- `npx eslint .` — passes with no warnings
- `npm run build` — production build succeeds

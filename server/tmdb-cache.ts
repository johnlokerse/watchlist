import { queries } from './db.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const TMDB_CACHE_STALE_RESERVE_MS = 30 * DAY;

const TTL_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/^\/genre\//, 7 * DAY],
  [/^\/watch\/providers\//, 7 * DAY],
  [/^\/(movie|tv)\/\d+\/(recommendations|similar)$/, 7 * DAY],
  [/^\/person\/\d+\//, 7 * DAY],
  [/^\/movie\/\d+$/, 24 * HOUR],
  [/^\/tv\/\d+(\/season\/\d+)?$/, 6 * HOUR],
  [/^\/(trending|discover)\//, 6 * HOUR],
  [/^\/search\//, HOUR],
];

const DETAIL_APPEND: Record<string, string> = {
  movie: 'credits,watch/providers,videos,release_dates',
  tv: 'credits,watch/providers,external_ids,videos',
};

export type TmdbCacheStatus = 'HIT' | 'MISS' | 'STALE';

export interface TmdbCacheResult {
  payload: string;
  status: TmdbCacheStatus;
}

export class TmdbCacheInvalidatedError extends Error {
  constructor() {
    super('TMDB cache was invalidated during the request');
    this.name = 'TmdbCacheInvalidatedError';
  }
}

/** Normalize a TMDB path's parameters without ever retaining credentials. */
export function canonicalParams(path: string, params: URLSearchParams): URLSearchParams {
  const canonical = new URLSearchParams(params);
  canonical.delete('api_key');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const detail = /^\/(movie|tv)\/\d+$/.exec(normalizedPath);
  if (detail) canonical.set('append_to_response', DETAIL_APPEND[detail[1]]);
  canonical.sort();
  return canonical;
}

/** Return the first matching TTL, with a one-hour default for unknown paths. */
export function getTmdbCacheTtl(path: string): number {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return TTL_RULES.find(([pattern]) => pattern.test(normalizedPath))?.[1] ?? HOUR;
}

interface InFlightRequest {
  generation: number;
  promise: Promise<TmdbCacheResult>;
}

let cacheGeneration = 0;
const inFlight = new Map<string, InFlightRequest>();

/** Clear cached data and prevent older in-flight loads from repopulating it. */
export function invalidateTmdbCache(): void {
  cacheGeneration += 1;
  inFlight.clear();
  queries.clearTmdbCache();
}

/**
 * Read a raw response through SQLite, coalescing concurrent loads for one key.
 * Expired responses remain available for a limited reserve after a temporary failure.
 */
export async function readThrough(
  key: string,
  ttlMs: number,
  load: () => Promise<string>,
  canServeStale: (err: unknown) => boolean,
): Promise<TmdbCacheResult> {
  const generation = cacheGeneration;
  const cached = queries.getTmdbCache(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { payload: cached.payload, status: 'HIT' };
  }

  const pending = inFlight.get(key);
  if (pending?.generation === generation) return pending.promise;

  const request: Promise<TmdbCacheResult> = Promise.resolve()
    .then(() => load())
    .then((payload): TmdbCacheResult => {
      if (generation !== cacheGeneration) throw new TmdbCacheInvalidatedError();
      queries.saveTmdbCache(key, payload, ttlMs);
      return { payload, status: 'MISS' };
    })
    .catch((err: unknown): TmdbCacheResult => {
      // Never fall back to the entry snapshot: it may have been invalidated.
      if (generation !== cacheGeneration) throw new TmdbCacheInvalidatedError();
      const stale = queries.getTmdbCache(key);
      const now = Date.now();
      if (
        stale &&
        stale.expiresAt <= now &&
        now - stale.expiresAt <= TMDB_CACHE_STALE_RESERVE_MS &&
        canServeStale(err)
      ) {
        return { payload: stale.payload, status: 'STALE' };
      }
      throw err;
    })
    .finally(() => {
      // An invalidated request must not delete a newer request for this key.
      if (inFlight.get(key)?.promise === request) inFlight.delete(key);
    });

  inFlight.set(key, { generation, promise: request });
  return request;
}

/** Purge old records at startup and daily; the caller controls when this starts. */
export function startTmdbCacheCleanup(): NodeJS.Timeout {
  const purge = () => queries.purgeTmdbCache(TMDB_CACHE_STALE_RESERVE_MS);
  purge();
  const timer = setInterval(purge, DAY);
  timer.unref();
  return timer;
}

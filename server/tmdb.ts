import type { Request, Response } from 'express';
import { queries } from './db.js';
import {
  canonicalParams,
  getTmdbCacheTtl,
  readThrough,
  TmdbCacheInvalidatedError,
} from './tmdb-cache.js';
import type { TmdbCacheResult } from './tmdb-cache.js';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_PROXY_PREFIX = '/api/tmdb';

export interface TmdbApiResponse extends Record<string, unknown> {
  results?: Record<string, unknown>[];
  credits?: {
    cast?: Array<{ name: string; character: string }>;
  };
  runtime?: unknown;
  episode_run_time?: unknown[];
  status?: unknown;
  tagline?: unknown;
  cast?: Record<string, unknown>[];
  title?: string;
  vote_average?: number;
  vote_count?: number;
  popularity?: number;
  episodes?: Record<string, unknown>[];
  'watch/providers'?: {
    results?: Record<string, { flatrate?: { provider_id: number }[] }>;
  };
}

export class TmdbTokenMissingError extends Error {
  constructor() {
    super('TMDB API token is missing. Configure the TMDB API token in Settings.');
    this.name = 'TmdbTokenMissingError';
  }
}

export class TmdbHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, statusText = '') {
    super(`TMDB ${status}${statusText ? `: ${statusText}` : ''}`);
    this.name = 'TmdbHttpError';
    this.status = status;
    this.body = body;
  }
}

export function isTmdbTokenMissingError(err: unknown): err is TmdbTokenMissingError {
  return err instanceof TmdbTokenMissingError;
}

function getTmdbApiToken(): string {
  const settings = queries.getSettings();
  const rawToken = settings.tmdbApiToken;
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';

  if (!token) {
    throw new TmdbTokenMissingError();
  }

  return token;
}

export function hasTmdbApiToken(): boolean {
  const settings = queries.getSettings();
  const rawToken = settings.tmdbApiToken;
  return typeof rawToken === 'string' && rawToken.trim().length > 0;
}

function normalizePath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

function isTmdbReadAccessToken(token: string): boolean {
  return token.split('.').length === 3;
}

function applyTmdbAuth(url: URL, token: string): Record<string, string> {
  if (isTmdbReadAccessToken(token)) {
    return { Authorization: `Bearer ${token}` };
  }

  url.searchParams.set('api_key', token);
  return {};
}

/** Rate limits, outages and network errors; not 401 or 404, which are real answers. */
function isTemporaryFailure(err: unknown): boolean {
  return !(err instanceof TmdbHttpError) || err.status === 429 || err.status >= 500;
}

type TmdbParams = Record<string, string> | URLSearchParams;

async function tmdbRequest(
  path: string,
  params: TmdbParams = {},
  accept?: string,
): Promise<TmdbCacheResult> {
  // A token change invalidates older loads; retry once with the current token.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Always check the token first, even when a valid cached response exists.
    const token = getTmdbApiToken();
    const normalizedPath = normalizePath(path);
    const canonical = canonicalParams(
      normalizedPath,
      params instanceof URLSearchParams ? params : new URLSearchParams(params),
    );
    const key = `${normalizedPath}?${canonical.toString()}`;

    try {
      return await readThrough(
        key,
        getTmdbCacheTtl(normalizedPath),
        async () => {
          const url = new URL(`${TMDB_BASE_URL}${normalizedPath}`);
          canonical.forEach((value, param) => url.searchParams.append(param, value));
          const headers = {
            ...applyTmdbAuth(url, token),
            ...(accept ? { Accept: accept } : {}),
          };

          // Log only the path: a v3 credential must never appear in logs via the URL.
          if (process.env.TMDB_LOG === '1') console.log(`[tmdb] ${normalizedPath}`);
          const response = await fetch(url, { headers });
          const body = await response.text();
          if (!response.ok) {
            throw new TmdbHttpError(response.status, body, response.statusText);
          }

          // Cache the original text, but only after proving that it is valid JSON.
          try {
            JSON.parse(body);
          } catch {
            throw new Error('TMDB returned invalid JSON');
          }
          return body;
        },
        isTemporaryFailure,
      );
    } catch (err) {
      if (!(err instanceof TmdbCacheInvalidatedError) || attempt === 1) throw err;
    }
  }

  throw new TmdbCacheInvalidatedError();
}

export async function tmdbFetchJson<T = TmdbApiResponse>(
  path: string,
  params: Record<string, string> = {},
): Promise<T> {
  const { payload } = await tmdbRequest(path, params);
  return JSON.parse(payload) as T;
}

function getProxyPathAndParams(req: Request): { path: string; params: URLSearchParams } {
  const prefixIndex = req.originalUrl.indexOf(TMDB_PROXY_PREFIX);
  const suffix = prefixIndex >= 0
    ? req.originalUrl.slice(prefixIndex + TMDB_PROXY_PREFIX.length)
    : '';
  const pathAndQuery = suffix.startsWith('/') || suffix.startsWith('?') ? suffix : `/${suffix}`;
  const queryIndex = pathAndQuery.indexOf('?');
  const path = queryIndex >= 0 ? pathAndQuery.slice(0, queryIndex) : pathAndQuery;
  const query = queryIndex >= 0 ? pathAndQuery.slice(queryIndex + 1) : '';
  return { path: normalizePath(path || '/'), params: new URLSearchParams(query) };
}

export async function handleTmdbProxy(req: Request, res: Response) {
  try {
    const { path, params } = getProxyPathAndParams(req);
    const result = await tmdbRequest(path, params, req.get('accept') ?? 'application/json');
    res.setHeader('X-Tmdb-Cache', result.status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(result.payload);
  } catch (err) {
    if (isTmdbTokenMissingError(err)) {
      res.status(503).json({
        error: 'tmdb_token_missing',
        message: err.message,
      });
      return;
    }

    // Preserve real TMDB answers, including 401 and 404, for the browser.
    if (err instanceof TmdbHttpError) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(err.status).send(err.body);
      return;
    }

    console.error('TMDB proxy error:', err);
    res.status(502).json({
      error: 'tmdb_proxy_error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

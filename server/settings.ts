import { queries } from './db.js';
import { invalidateTmdbCache } from './tmdb-cache.js';

function tmdbToken(settings: Record<string, unknown>): string {
  return typeof settings.tmdbApiToken === 'string' ? settings.tmdbApiToken.trim() : '';
}

/** Persist settings and invalidate TMDB data whenever the credential changes. */
export function saveSettings(settings: Record<string, unknown>): void {
  const beforeToken = tmdbToken(queries.getSettings());
  queries.saveSettings(settings);
  const afterToken = tmdbToken(queries.getSettings());
  if (beforeToken !== afterToken) invalidateTmdbCache();
}

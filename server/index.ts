import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { queries } from './db.js';
import type { SeasonCheckInput } from './db.js';
import { createMcpRouter } from './mcp-server.js';
import { handleWatchLinks } from './watch-links.js';
import { getAppVersion } from './app-info.js';
import { handleTmdbProxy, hasTmdbApiToken, tmdbFetchJson } from './tmdb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(cors());
app.use(express.json());

// ── AI / Copilot SDK (optional, only when GH_TOKEN is set) ─────────
// Starts as "GH_TOKEN is present" and is set to false if the SDK fails to boot.
let AI_ENABLED = Boolean(process.env.GH_TOKEN?.trim());

// ── MCP (Model Context Protocol) server ───────────────────────────
app.use(createMcpRouter());

// ── Library REST API ──────────────────────────────────────────────

// GET /api/version — running backend version
app.get('/api/version', (_req, res) => {
  res.json({ version: getAppVersion() });
});

// GET /api/ai/status — whether AI features (Copilot SDK) are enabled
app.get('/api/ai/status', (_req, res) => {
  res.json({ enabled: AI_ENABLED });
});

// GET /api/tmdb/* — server-side TMDB proxy using the runtime settings token
app.get('/api/tmdb{/*tmdbPath}', handleTmdbProxy);

// POST /api/tmdb-ratings — fetch TMDB vote_average for library items
app.post('/api/tmdb-ratings', async (req, res) => {
  try {
    const { items } = req.body as { items: { tmdbId: number; contentType: string }[] };
    if (!Array.isArray(items) || items.length === 0) {
      res.json({ ratings: {} });
      return;
    }

    const ratings: Record<string, number> = {};
    const BATCH_SIZE = 10;

    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const batch = items.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async ({ tmdbId, contentType }) => {
          const path = contentType === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}`;
          const data = await tmdbFetchJson(path);
          const key = `${contentType}-${tmdbId}`;
          if (data.vote_average != null) {
            return { key, voteAverage: data.vote_average };
          }
          return null;
        }),
      );
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          ratings[result.value.key] = result.value.voteAverage;
        }
      }
    }

    res.json({ ratings });
  } catch (err) {
    console.error('Failed to fetch TMDB ratings:', err);
    res.status(500).json({ error: 'Failed to fetch TMDB ratings' });
  }
});

// POST /api/tmdb-watch-providers — fetch flatrate provider IDs for library items
app.post('/api/tmdb-watch-providers', async (req, res) => {
  try {
    const { items, country } = req.body as {
      items: { tmdbId: number; contentType: string }[];
      country?: string;
    };
    if (!Array.isArray(items) || items.length === 0) {
      res.json({ providers: {} });
      return;
    }

    const regionCode = (country ?? '').trim().toUpperCase() || 'US';
    const providers: Record<string, number[]> = {};
    const BATCH_SIZE = 10;

    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const batch = items.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async ({ tmdbId, contentType }) => {
          const path = contentType === 'movie' ? `/movie/${tmdbId}/watch/providers` : `/tv/${tmdbId}/watch/providers`;
          const data = await tmdbFetchJson<{
            results?: Record<string, { flatrate?: { provider_id: number }[] }>;
          }>(path);
          const key = `${contentType}-${tmdbId}`;
          const ids = data.results?.[regionCode]?.flatrate?.map((p) => p.provider_id) ?? [];
          return { key, ids };
        }),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') {
          providers[result.value.key] = result.value.ids;
        }
      }
    }

    res.json({ providers });
  } catch (err) {
    console.error('Failed to fetch TMDB watch providers:', err);
    res.status(500).json({ error: 'Failed to fetch TMDB watch providers' });
  }
});

// GET /api/library — list items (optional ?contentType=&status=)
app.get('/api/library', (req, res) => {
  const { contentType, status } = req.query as { contentType?: string; status?: string };
  res.json(queries.getAllItems(contentType, status));
});

// GET /api/library/:tmdbId/:type — single item lookup
app.get('/api/library/:tmdbId/:type', (req, res) => {
  const item = queries.getItemByTmdb(Number(req.params.tmdbId), req.params.type);
  if (!item) { res.status(404).json({ error: 'Not found' }); return; }
  res.json(item);
});

// POST /api/library — add item (skips if already exists)
app.post('/api/library', (req, res) => {
  const id = queries.addItem(req.body);
  res.json({ id });
});

// PATCH /api/library/:id — update item fields
app.patch('/api/library/:id', (req, res) => {
  queries.updateItem(Number(req.params.id), req.body);
  res.json({ ok: true });
});

// DELETE /api/library/:id — remove item + series progress
app.delete('/api/library/:id', (req, res) => {
  queries.deleteItem(Number(req.params.id));
  res.json({ ok: true });
});

// GET /api/progress — all series progress rows (library badges)
app.get('/api/progress', (_req, res) => {
  res.json(queries.getAllProgress());
});

// GET /api/progress/:tmdbId — series progress
app.get('/api/progress/:tmdbId', (req, res) => {
  const p = queries.getProgress(Number(req.params.tmdbId));
  res.json(p);
});

// GET /api/series/season-check/pending — series due for a TMDB season check
app.get('/api/series/season-check/pending', (_req, res) => {
  res.json({ tmdbIds: queries.getPendingSeasonChecks() });
});

// POST /api/series/season-check — reconcile series against current TMDB seasons
app.post('/api/series/season-check', (req, res) => {
  const { checks } = req.body as { checks?: SeasonCheckInput[] };
  res.json({ results: queries.applySeasonChecks(checks ?? []) });
});

// PUT /api/progress — upsert series progress
app.put('/api/progress', (req, res) => {
  queries.upsertProgress(req.body);
  res.json({ ok: true });
});

// GET /api/episodes/:tmdbId/:season — watched episodes for a season
app.get('/api/episodes/:tmdbId/:season', (req, res) => {
  res.json(queries.getEpisodes(Number(req.params.tmdbId), Number(req.params.season)));
});

// POST /api/episodes/toggle — toggle a single episode
app.post('/api/episodes/toggle', (req, res) => {
  const { tmdbId, season, episode } = req.body;
  res.json(queries.toggleEpisode(tmdbId, season, episode));
});

// POST /api/episodes/import — bulk INSERT OR IGNORE, used by JSON import
app.post('/api/episodes/import', (req, res) => {
  const { entries } = req.body as { entries: { tmdbId: number; season: number; episode: number; watchedAt?: string | null }[] };
  queries.bulkInsertEpisodes(entries ?? []);
  res.json({ ok: true });
});

// POST /api/episodes/season — mark entire season watched
app.post('/api/episodes/season', (req, res) => {
  const { tmdbId, season, episodes } = req.body;
  queries.markSeasonWatched(tmdbId, season, episodes);
  res.json({ ok: true });
});

// GET /api/insights — dated watch events for the insights dashboard
app.get('/api/insights', (_req, res) => {
  res.json(queries.getInsights());
});

// GET /api/library/:tmdbId/:type/watch-log — list rewatch entries
app.get('/api/library/:tmdbId/:type/watch-log', (req, res) => {
  res.json(queries.getWatchLog(Number(req.params.tmdbId), req.params.type));
});

// POST /api/watch-log — append a rewatch entry
app.post('/api/watch-log', (req, res) => {
  const { tmdbId, contentType, watchedAt, note } = req.body as {
    tmdbId: number; contentType: string; watchedAt?: string; note?: string;
  };
  const id = queries.addWatchLog({ tmdbId, contentType, watchedAt, note });
  res.json({ id });
});

// DELETE /api/watch-log/:id — remove a rewatch entry
app.delete('/api/watch-log/:id', (req, res) => {
  queries.deleteWatchLog(Number(req.params.id));
  res.json({ ok: true });
});

// POST /api/migrate — one-time Dexie import
app.post('/api/migrate', (req, res) => {
  try {
    queries.migrate(req.body);
    res.json({ ok: true, message: 'Migration complete' });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /api/library/clear — clear all data
app.post('/api/library/clear', (_req, res) => {
  queries.clearAll();
  res.json({ ok: true });
});

// GET /api/library/export — export library
app.get('/api/library/export', (_req, res) => {
  res.json(queries.exportAll());
});

// GET /api/settings — get all settings
app.get('/api/settings', (_req, res) => {
  res.json(queries.getSettings());
});

// PUT /api/settings — save all settings
app.put('/api/settings', (req, res) => {
  queries.saveSettings(req.body);
  res.json({ ok: true });
});

// GET /api/watch-links/:contentType/:tmdbId — exact provider deep links
app.get('/api/watch-links/:contentType/:tmdbId', handleWatchLinks);

// ── AI routes (only registered when GH_TOKEN is set) ───────────────
if (AI_ENABLED) {
  try {
    const { registerCopilotRoutes } = await import('./copilot.js');
    const status = await registerCopilotRoutes(app);
    AI_ENABLED = status.enabled;
    if (!status.enabled) {
      console.warn('⚠ Copilot SDK failed to start — AI features are disabled.');
    }
  } catch (err) {
    AI_ENABLED = false;
    console.error('✗ Failed to load Copilot SDK module — AI features disabled:', err);
  }
} else {
  console.log('○ GH_TOKEN not set — AI features (chat, recaps) are disabled.');
}

const PORT = 3001;

// In production, serve the built Vite frontend from dist/
if (process.env.NODE_ENV === 'production') {
  const distDir = path.join(__dirname, '..', 'dist');
  app.use(express.static(distDir));
  app.get('*splat', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Chat server ready on http://localhost:${PORT}`);
  console.log(`AI features: ${AI_ENABLED ? '✓ enabled' : '○ disabled (set GH_TOKEN to enable)'}`);
  console.log(`TMDB token: ${hasTmdbApiToken() ? '✓ configured in settings' : '✗ missing in settings (configure in Settings)'}`);
});

import express from 'express';
import cors from 'cors';
import { mkdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { CopilotClient } from '@github/copilot-sdk';
import { tmdbTools } from './tools.js';
import { queries } from './db.js';
import type { SeasonCheckInput } from './db.js';
import { createMcpRouter } from './mcp-server.js';
import { handleWatchLinks } from './watch-links.js';
import { getAppVersion } from './app-info.js';
import { handleTmdbProxy, hasTmdbApiToken, tmdbFetchJson } from './tmdb.js';
import type { TmdbApiResponse } from './tmdb.js';
import { startTmdbCacheCleanup } from './tmdb-cache.js';
import { saveSettings } from './settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(cors());
app.use(express.json());
startTmdbCacheCleanup();

// ── MCP (Model Context Protocol) server ───────────────────────────
app.use(createMcpRouter());

// ── Library REST API ──────────────────────────────────────────────

// GET /api/version — running backend version
app.get('/api/version', (_req, res) => {
  res.json({ version: getAppVersion() });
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
          const path = contentType === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}`;
          const data = await tmdbFetchJson<TmdbApiResponse>(path);
          const key = `${contentType}-${tmdbId}`;
          const ids = data['watch/providers']?.results?.[regionCode]?.flatrate
            ?.map((p) => p.provider_id) ?? [];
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
  saveSettings(req.body);
  res.json({ ok: true });
});

// GET /api/watch-links/:contentType/:tmdbId — exact provider deep links
app.get('/api/watch-links/:contentType/:tmdbId', handleWatchLinks);

// ── Chat models endpoint ──────────────────────────────────────────
app.get('/api/chat/models', async (req, res) => {
  const allSettings = queries.getSettings() as Record<string, unknown>;
  const enabled = allSettings.openrouterEnabled === true;
  const apiKey = typeof allSettings.openrouterApiKey === 'string' ? allSettings.openrouterApiKey : '';

  if (enabled && apiKey) {
    try {
      const response = await fetch('https://openrouter.ai/api/v1/models', {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!response.ok) {
        res.status(response.status).json({ error: `OpenRouter API error: ${response.statusText}` });
        return;
      }
      const body = (await response.json()) as { data: { id: string; name: string }[] };
      const models = (body.data ?? []).map((m) => ({ id: m.id, name: m.name }));
      res.json(models);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  // Fallback: return Copilot models (populated after client.start())
  res.json(copilotModels);
});

let copilotModels: { id: string; name: string }[] = [];

function resolveWatchlistCopilotConfigDir() {
  const override = process.env.WATCHLIST_COPILOT_CONFIG_DIR?.trim();
  if (override) return path.resolve(override);

  const copilotHome = process.env.COPILOT_HOME?.trim()
    ? path.resolve(process.env.COPILOT_HOME.trim())
    : path.join(os.homedir(), '.copilot');

  return path.join(copilotHome, 'watchlist-sessions');
}

const watchlistCopilotConfigDir = resolveWatchlistCopilotConfigDir();
const watchlistWorkingDirectory = path.resolve(process.cwd());
mkdirSync(watchlistCopilotConfigDir, { recursive: true });

const client = new CopilotClient({
  cliArgs: ['--config-dir', watchlistCopilotConfigDir],
});
const approveAllPermissions = async () => ({ kind: 'approved' as const });

try {
  await client.start();
  console.log('✓ Copilot SDK client started');
  const models = await client.listModels();
  copilotModels = models.map((m: { id: string }) => ({ id: m.id, name: m.id }));
  console.log('Available models:', copilotModels.map((m) => m.id).join(', '));
} catch (err) {
  console.error('✗ Failed to start Copilot SDK — is the Copilot CLI installed?', err);
  process.exit(1);
}

type ActiveSession = Awaited<ReturnType<typeof client.createSession>>;
const sessions = new Map<string, ActiveSession>();

async function listWatchlistSessions() {
  return client.listSessions({ cwd: watchlistWorkingDirectory });
}

async function hasPersistedWatchlistSession(sessionId: string) {
  return (await listWatchlistSessions()).some((session) => session.sessionId === sessionId);
}

interface LibraryItem {
  title: string;
  contentType: string;
  status: string;
  userRating: number | null;
}

function buildLibraryContext(library: LibraryItem[]): string {
  if (!library.length) return 'The user has no items in their library yet.';

  const watched = library.filter((i) => i.status === 'watched');
  const watching = library.filter((i) => i.status === 'watching');
  const planned = library.filter((i) => i.status === 'plan_to_watch');
  const dropped = library.filter((i) => i.status === 'dropped');

  const fmt = (item: LibraryItem) =>
    `  - "${item.title}" (${item.contentType})${item.userRating ? ` ★${item.userRating}/10` : ''}`;

  const sections: string[] = [];
  if (watched.length) sections.push(`Watched (${watched.length}):\n${watched.map(fmt).join('\n')}`);
  if (watching.length) sections.push(`Currently watching (${watching.length}):\n${watching.map(fmt).join('\n')}`);
  if (planned.length) sections.push(`Plan to watch (${planned.length}):\n${planned.map(fmt).join('\n')}`);
  if (dropped.length) sections.push(`Dropped (${dropped.length}):\n${dropped.map(fmt).join('\n')}`);

  return sections.join('\n\n');
}

// Default Watch Assistant model (used when OpenRouter is not configured)
const DEFAULT_CHAT_MODEL = 'gpt-6-luna';
const DEFAULT_CHAT_REASONING_EFFORT = 'high' as const;

// POST /api/chat/session — create a new Copilot session with library context
app.post('/api/chat/session', async (req, res) => {
  try {
    // Read library from SQLite — cast needed because SQLite stores dates as ISO strings
    const library = queries.getAllItems();

    // Optional model override passed directly in the request body
    // (used when switching models in the chat to avoid a race with PUT /api/settings)
    const modelOverride = typeof req.body.model === 'string' && req.body.model ? req.body.model : null;

    // Check if OpenRouter is configured
    const allSettings = queries.getSettings() as Record<string, unknown>;
    const openrouterEnabled = allSettings.openrouterEnabled === true;
    const openrouterApiKey = typeof allSettings.openrouterApiKey === 'string' ? allSettings.openrouterApiKey : '';
    const openrouterModel = typeof allSettings.openrouterModel === 'string' ? allSettings.openrouterModel : '';

    // Resolve the model to use: request-body override > DB setting > default
    const resolvedModel = modelOverride ?? (openrouterEnabled && openrouterModel ? openrouterModel : DEFAULT_CHAT_MODEL);

    const sessionConfig: Parameters<typeof client.createSession>[0] = {
      model: resolvedModel,
      streaming: true,
      workingDirectory: watchlistWorkingDirectory,
      configDir: watchlistCopilotConfigDir,
      tools: tmdbTools,
      onPermissionRequest: approveAllPermissions,
      // Reasoning effort is tuned for the default model; OpenRouter models may not support it.
      ...(resolvedModel === DEFAULT_CHAT_MODEL && { reasoningEffort: DEFAULT_CHAT_REASONING_EFFORT }),
      systemMessage: {
        content: `You are a friendly movie and TV series recommendation assistant embedded in the user's personal watchlist app.

You have full access to the user's personal library below. Use it to give **personalized** recommendations — not generic ones.

${buildLibraryContext(library)}

Guidelines:
- Be conversational, concise, and enthusiastic about movies/TV.
- Always cross-reference the user's library before suggesting something they've already seen.
- CRITICAL: Your training data may be outdated. For ANY factual question about movies or series (sequels, release dates, cast, upcoming titles, franchise info), ALWAYS use searchTMDB first to get current, real-time data from TMDB. Never rely solely on your training data for factual claims.
- When the user asks about sequels, prequels, successors, or related movies in a franchise, use searchTMDB to find the title, then getTMDBDetails for full info, then getSimilar or getRecommendations to find related titles in the franchise.
- IMPORTANT: For every movie or series you suggest, you MUST first use searchTMDB to find its TMDB ID, then format the title as a markdown link using this exact pattern: [Title](add:movie/TMDB_ID) for movies or [Title](add:tv/TMDB_ID) for TV series. Always include the TMDB ID in the link — never suggest a title without this link format.
- Format suggestions as short lists: linked title, one-sentence pitch, and why it matches their taste.
- If the user asks about a specific upcoming title, search for it on TMDB first to get its ID, then use getSimilar/getRecommendations.`,
      },
    };

    // Inject OpenRouter provider when enabled and we have an API key
    if (openrouterEnabled && openrouterApiKey) {
      sessionConfig.provider = {
        type: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: openrouterApiKey,
      };
    }

    const session = await client.createSession(sessionConfig);

    sessions.set(session.sessionId, session);
    res.json({ sessionId: session.sessionId });
  } catch (err) {
    console.error('Error creating session:', err);
    res.status(500).json({ error: String(err) });
  }
});

// POST /api/chat/message — send message, stream response via SSE
app.post('/api/chat/message', async (req, res) => {
  const { sessionId, message } = req.body as { sessionId: string; message: string };
  const session = sessions.get(sessionId);
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  // Disable Nagle's algorithm so each res.write() is sent immediately as its own TCP packet
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (data: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Subscribe to delta events for real streaming
  let accumulated = '';
  let deltaCount = 0;
  const unsubDelta = session.on('assistant.message_delta', (event) => {
    const content = event.data.deltaContent;
    if (content) {
      deltaCount++;
      if (deltaCount === 1) console.log(`[chat] streaming started (first delta: "${content.substring(0, 30)}")`);
      accumulated += content;
      send({ type: 'delta', content });
    }
  });

  req.on('close', () => { unsubDelta(); });

  try {
    // sendAndWait is reliable; delta events above provide streaming if supported
    const result = await session.sendAndWait({ prompt: message }, 90_000);

    // If no deltas arrived, simulate streaming word-by-word so the chat doesn't pop in all at once
    if (!accumulated) {
      console.log('[chat] no delta events received — falling back to word-by-word streaming');
      const content = result?.data?.content ?? 'No response received.';
      const words = content.split(/(\s+)/);
      for (const word of words) {
        if (word) {
          send({ type: 'delta', content: word });
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
      }
    } else {
      console.log(`[chat] streaming complete (${deltaCount} delta events)`);
    }

    send({ type: 'done' });
  } catch (err) {
    console.error('sendAndWait error:', err);
    send({ type: 'error', message: String(err) });
    send({ type: 'done' });
  } finally {
    unsubDelta();
    res.end();
  }
});

// DELETE /api/chat/session/:id — disconnect session (history preserved on disk)
app.delete('/api/chat/session/:id', async (req, res) => {
  const session = sessions.get(req.params.id);
  if (session) {
    await session.disconnect().catch(() => {});
    sessions.delete(req.params.id);
  }
  res.json({ ok: true });
});

// GET /api/chat/sessions — list persisted watchlist chat sessions for this app's working directory
app.get('/api/chat/sessions', async (_req, res) => {
  try {
    const list = await listWatchlistSessions();
    const sorted = list.sort((a, b) => b.modifiedTime.getTime() - a.modifiedTime.getTime());
    res.json(sorted.map((s) => ({
      sessionId: s.sessionId,
      startTime: s.startTime.toISOString(),
      modifiedTime: s.modifiedTime.toISOString(),
      summary: s.summary ?? null,
    })));
  } catch (err) {
    console.error('Error listing sessions:', err);
    res.status(500).json({ error: String(err) });
  }
});

// POST /api/chat/session/resume — resume an existing session
app.post('/api/chat/session/resume', async (req, res) => {
  const { sessionId } = req.body as { sessionId: string };
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId required' });
    return;
  }
  try {
    // Disconnect and remove from map if already active (prevents duplicate)
    const existing = sessions.get(sessionId);
    if (existing) {
      await existing.disconnect().catch(() => {});
      sessions.delete(sessionId);
    } else if (!(await hasPersistedWatchlistSession(sessionId))) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const session = await client.resumeSession(sessionId, {
      tools: tmdbTools,
      onPermissionRequest: approveAllPermissions,
      streaming: true,
      workingDirectory: watchlistWorkingDirectory,
      configDir: watchlistCopilotConfigDir,
    });
    sessions.set(session.sessionId, session);
    res.json({ sessionId: session.sessionId });
  } catch (err) {
    console.error('Error resuming session:', err);
    res.status(500).json({ error: String(err) });
  }
});

// GET /api/chat/session/:id/messages — retrieve message history for a session
app.get('/api/chat/session/:id/messages', async (req, res) => {
  const sessionId = req.params.id;
  let session = sessions.get(sessionId);

  // If not currently active, resume it temporarily to fetch messages
  if (!session) {
    if (!(await hasPersistedWatchlistSession(sessionId))) {
      res.status(404).json({ error: 'Session not found or could not be resumed' });
      return;
    }

    try {
      session = await client.resumeSession(sessionId, {
        tools: tmdbTools,
        onPermissionRequest: approveAllPermissions,
        streaming: true,
        workingDirectory: watchlistWorkingDirectory,
        configDir: watchlistCopilotConfigDir,
      });
      sessions.set(sessionId, session);
    } catch {
      res.status(404).json({ error: 'Session not found or could not be resumed' });
      return;
    }
  }

  try {
    const events = await session.getMessages();
    const messages = events
      .filter((e) => e.type === 'user.message' || e.type === 'assistant.message')
      .map((e) => {
        if (e.type === 'user.message') {
          return { id: e.id, role: 'user' as const, content: (e.data as { content: string }).content };
        }
        return { id: e.id, role: 'assistant' as const, content: (e.data as { content: string }).content };
      })
      .filter((m) => m.content && m.content.trim().length > 0);
    res.json(messages);
  } catch (err) {
    console.error('Error fetching messages:', err);
    res.status(500).json({ error: String(err) });
  }
});

// POST /api/recap/episode — stream an AI episode recap via TVMaze + Copilot SDK (SSE)
app.post('/api/recap/episode', async (req, res) => {
  const { imdbId, seasonNumber, episodeNumber, episodeTitle, seriesTitle } = req.body as {
    imdbId: string;
    seasonNumber: number;
    episodeNumber: number;
    episodeTitle: string;
    seriesTitle: string;
  };

  // Open the SSE stream immediately so the client sees a response right away
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (data: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  let recapSession: ActiveSession | null = null;
  let unsubDelta: (() => void) | undefined;

  try {
    // Step 1: Resolve TVMaze show ID from IMDb ID
    const tvmazeShowRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`);
    if (!tvmazeShowRes.ok) throw new Error('Series not found on TVMaze');
    const tvmazeShow = await tvmazeShowRes.json() as { id: number };

    // Step 2: Fetch the specific episode from TVMaze
    const tvmazeEpRes = await fetch(
      `https://api.tvmaze.com/shows/${tvmazeShow.id}/episodebynumber?season=${seasonNumber}&number=${episodeNumber}`
    );
    if (!tvmazeEpRes.ok) throw new Error('Episode not found on TVMaze');
    const tvmazeEp = await tvmazeEpRes.json() as { summary?: string };

    // Step 3: Strip HTML tags from TVMaze summary
    const summary = (tvmazeEp.summary ?? '').replace(/<[^>]+>/g, '').trim();
    if (!summary) throw new Error('No episode summary available for this episode');

    // Step 4: Create a streaming Copilot session focused on recap writing
    recapSession = await client.createSession({
      model: 'claude-sonnet-4.6',
      streaming: true,
      workingDirectory: watchlistWorkingDirectory,
      configDir: watchlistCopilotConfigDir,
      onPermissionRequest: approveAllPermissions,
      systemMessage: {
        content: `You are a TV episode recap writer. Your only job is to take an episode description and rewrite it as an engaging, present-tense recap paragraph of 3–5 sentences.

Rules you must always follow:
- ALWAYS write a recap. Never refuse, never say you lack information.
- Use ONLY the provided description as your source — do not rely on training data or prior knowledge.
- Expand the description into a vivid, readable recap: describe the tension, character reactions, and stakes implied by the description.
- Write in the present tense ("Sam discovers…", "Tensions rise as…").
- Do not add headers, labels, or meta-commentary. Output only the recap text.`,
      },
    });

    // Step 5: Forward each delta chunk to the client as an SSE event
    let accumulated = '';
    unsubDelta = recapSession.on('assistant.message_delta', (event) => {
      const content = event.data.deltaContent;
      if (content) {
        accumulated += content;
        send({ type: 'delta', content });
      }
    });

    // Step 6: Await full completion (delta events fire concurrently)
    const result = await recapSession.sendAndWait(
      {
        prompt: `Rewrite the following episode description as an engaging recap paragraph for ${seriesTitle} — Season ${seasonNumber}, Episode ${episodeNumber}: "${episodeTitle}"\n\nEpisode description:\n${summary}`,
      },
      30_000
    );

    // Fallback: if no delta events fired, simulate word-by-word streaming
    if (!accumulated) {
      const fallback = result?.data?.content ?? 'Unable to generate recap.';
      const words = fallback.split(/(\s+)/);
      for (const word of words) {
        send({ type: 'delta', content: word });
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    }

    send({ type: 'done' });
  } catch (err) {
    console.error('[recap] error:', err);
    send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    send({ type: 'done' });
  } finally {
    unsubDelta?.();
    if (recapSession) {
      await recapSession.disconnect().catch(() => {});
      await client.deleteSession(recapSession.sessionId).catch(() => {});
    }
    res.end();
  }
});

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
  console.log(`TMDB token: ${hasTmdbApiToken() ? '✓ configured in settings' : '✗ missing in settings (configure in Settings)'}`);
});

/**
 * Copilot SDK integration — only loaded when GH_TOKEN is set.
 * Exports registerCopilotRoutes() which attaches all /api/chat/* and /api/recap/*
 * endpoints to the Express app, plus the list of available Copilot models.
 */
import type { Express, Request, Response } from 'express';
import { mkdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { CopilotClient } from '@github/copilot-sdk';
import { tmdbTools } from './tools.js';
import { queries } from './db.js';

export interface CopilotStatus {
  enabled: boolean;
  models: { id: string; name: string }[];
}

function resolveWatchlistCopilotConfigDir() {
  const override = process.env.WATCHLIST_COPILOT_CONFIG_DIR?.trim();
  if (override) return path.resolve(override);

  const copilotHome = process.env.COPILOT_HOME?.trim()
    ? path.resolve(process.env.COPILOT_HOME.trim())
    : path.join(os.homedir(), '.copilot');

  return path.join(copilotHome, 'watchlist-sessions');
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

export async function registerCopilotRoutes(app: Express): Promise<CopilotStatus> {
  const watchlistCopilotConfigDir = resolveWatchlistCopilotConfigDir();
  const watchlistWorkingDirectory = path.resolve(process.cwd());
  mkdirSync(watchlistCopilotConfigDir, { recursive: true });

  const client = new CopilotClient({
    cliArgs: ['--config-dir', watchlistCopilotConfigDir],
  });
  const approveAllPermissions = async () => ({ kind: 'approved' as const });

  let copilotModels: { id: string; name: string }[] = [];

  try {
    await client.start();
    console.log('✓ Copilot SDK client started');
    const models = await client.listModels();
    copilotModels = models.map((m: { id: string }) => ({ id: m.id, name: m.id }));
    console.log('Available models:', copilotModels.map((m) => m.id).join(', '));
  } catch (err) {
    console.error('✗ Failed to start Copilot SDK — AI features disabled. Is the Copilot CLI installed?', err);
    return { enabled: false, models: [] };
  }

  type ActiveSession = Awaited<ReturnType<typeof client.createSession>>;
  const sessions = new Map<string, ActiveSession>();

  async function listWatchlistSessions() {
    return client.listSessions({ cwd: watchlistWorkingDirectory });
  }

  async function hasPersistedWatchlistSession(sessionId: string) {
    return (await listWatchlistSessions()).some((session) => session.sessionId === sessionId);
  }

  // ── Chat models endpoint ──────────────────────────────────────────
  app.get('/api/chat/models', async (req: Request, res: Response) => {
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

  // POST /api/chat/session — create a new Copilot session with library context
  app.post('/api/chat/session', async (req: Request, res: Response) => {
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
  app.post('/api/chat/message', async (req: Request, res: Response) => {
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
  app.delete('/api/chat/session/:id', async (req: Request<{ id: string }>, res: Response) => {
    const session = sessions.get(req.params.id);
    if (session) {
      await session.disconnect().catch(() => {});
      sessions.delete(req.params.id);
    }
    res.json({ ok: true });
  });

  // GET /api/chat/sessions — list persisted watchlist chat sessions for this app's working directory
  app.get('/api/chat/sessions', async (_req: Request, res: Response) => {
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
  app.post('/api/chat/session/resume', async (req: Request, res: Response) => {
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
  app.get('/api/chat/session/:id/messages', async (req: Request<{ id: string }>, res: Response) => {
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
  app.post('/api/recap/episode', async (req: Request, res: Response) => {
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

  return { enabled: true, models: copilotModels };
}

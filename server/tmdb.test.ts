import assert from 'node:assert/strict';
import { beforeEach, test, type TestContext } from 'node:test';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { queries } from './db.js';
import { saveSettings } from './settings.js';
import {
  canonicalParams,
  invalidateTmdbCache,
  readThrough,
  TmdbCacheInvalidatedError,
  TMDB_CACHE_STALE_RESERVE_MS,
} from './tmdb-cache.js';
import {
  handleTmdbProxy,
  tmdbFetchJson,
  TmdbHttpError,
  TmdbTokenMissingError,
} from './tmdb.js';

const TOKEN = 'unit-test-token';
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

interface FetchCall {
  url: URL;
  init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubFetch(
  t: TestContext,
  handler: (call: FetchCall) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: new URL(input instanceof Request ? input.url : input), init };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

function cacheKey(path: string, params = new URLSearchParams()): string {
  return `${path}?${canonicalParams(path, params).toString()}`;
}

async function expectHttpError(promise: Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof TmdbHttpError);
    assert.equal(err.status, status);
    return true;
  });
}

function proxyRequest(originalUrl: string): ExpressRequest {
  return {
    originalUrl,
    get: (name: string) => name.toLowerCase() === 'accept' ? 'application/json' : undefined,
  } as unknown as ExpressRequest;
}

function proxyResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
    status(code: number) { statusCode = code; return res; },
    send(payload: unknown) { body = payload; return res; },
    json(payload: unknown) { body = payload; return res; },
  } as unknown as ExpressResponse;
  return { res, headers, status: () => statusCode, body: () => body };
}

beforeEach(() => {
  invalidateTmdbCache();
  queries.saveSettings({ tmdbApiToken: TOKEN });
});

test('one canonical detail record is shared by different append_to_response values', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ id: 7, vote_average: 8 }));
  const first = await tmdbFetchJson('/movie/7', { append_to_response: 'credits' });
  const second = await tmdbFetchJson('/movie/7', { append_to_response: 'videos' });

  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);
  assert.equal(
    calls[0].url.searchParams.get('append_to_response'),
    'credits,watch/providers,videos,release_dates',
  );
  assert.equal(calls[0].url.searchParams.get('api_key'), TOKEN);
  assert.ok(queries.getTmdbCache(cacheKey('/movie/7')));
  assert.equal(cacheKey('/movie/7').includes(TOKEN), false);
});

test('v4 credentials use bearer auth and stay out of the URL and cache key', async (t) => {
  const token = 'header.payload.signature';
  queries.saveSettings({ tmdbApiToken: token });
  const calls = stubFetch(t, () => jsonResponse({ id: 7 }));
  await tmdbFetchJson('/movie/7');

  assert.equal(calls[0].url.searchParams.has('api_key'), false);
  assert.equal(new Headers(calls[0].init?.headers).get('authorization'), `Bearer ${token}`);
  assert.equal(cacheKey('/movie/7').includes(token), false);
});

test('a record is a HIT just before TTL and a MISS just after TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let responseNumber = 0;
  const calls = stubFetch(t, () => jsonResponse({ response: ++responseNumber }));

  assert.deepEqual(await tmdbFetchJson('/movie/7'), { response: 1 });
  t.mock.timers.setTime(NOW + 24 * HOUR - 1);
  assert.deepEqual(await tmdbFetchJson('/movie/7'), { response: 1 });
  assert.equal(calls.length, 1);

  t.mock.timers.setTime(NOW + 24 * HOUR + 1);
  assert.deepEqual(await tmdbFetchJson('/movie/7'), { response: 2 });
  assert.equal(calls.length, 2);
});

test('three concurrent requests for one key share one upstream call', async (t) => {
  let release!: (response: Response) => void;
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const calls = stubFetch(t, () => gate);
  const pending = [
    tmdbFetchJson('/tv/7'),
    tmdbFetchJson('/tv/7', { append_to_response: 'credits' }),
    tmdbFetchJson('/tv/7', { append_to_response: 'videos' }),
  ];

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  release(jsonResponse({ id: 7 }));
  assert.deepEqual(await Promise.all(pending), [{ id: 7 }, { id: 7 }, { id: 7 }]);
});

test('parameter order does not change the key, but pages and search terms do', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ results: [] }));
  await tmdbFetchJson('/search/movie', { query: 'alien', page: '1' });
  await tmdbFetchJson('/search/movie', { page: '1', query: 'alien' });
  await tmdbFetchJson('/search/movie', { query: 'alien', page: '2' });
  await tmdbFetchJson('/search/movie', { query: 'other', page: '1' });
  assert.equal(calls.length, 3);
});

test('canonicalParams removes credentials and sorts parameters', () => {
  const canonical = canonicalParams('/movie/7', new URLSearchParams([
    ['z', 'last'],
    ['api_key', 'secret'],
    ['a', 'first'],
  ]));
  assert.equal(canonical.get('api_key'), null);
  assert.deepEqual([...canonical.keys()], ['a', 'append_to_response', 'z']);
});

test('404 is passed through and is never cached', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ status_message: 'Not found' }, 404));
  await expectHttpError(tmdbFetchJson('/movie/404'), 404);
  await expectHttpError(tmdbFetchJson('/movie/404'), 404);
  assert.equal(calls.length, 2);
  assert.equal(queries.getTmdbCache(cacheKey('/movie/404')), null);
});

test('temporary failures serve stale data, while 401 remains an error', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let mode = 'success';
  const calls = stubFetch(t, () => {
    if (mode === 'success') return jsonResponse({ value: 'cached' });
    if (mode === 'network') throw new Error('network unavailable');
    const status = mode === '429' ? 429 : mode === '503' ? 503 : 401;
    return jsonResponse({ error: mode }, status);
  });
  await tmdbFetchJson('/movie/7');
  t.mock.timers.setTime(NOW + 24 * HOUR + 1);

  for (const failure of ['429', '503', 'network']) {
    mode = failure;
    assert.deepEqual(await tmdbFetchJson('/movie/7'), { value: 'cached' });
  }
  mode = '401';
  await expectHttpError(tmdbFetchJson('/movie/7'), 401);
  assert.equal(calls.length, 5);
});

test('readThrough reports STALE for an eligible expired record', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  queries.saveTmdbCache('key', '{"old":true}', HOUR);
  t.mock.timers.setTime(NOW + HOUR + 1);
  const result = await readThrough(
    'key',
    HOUR,
    async () => { throw new Error('offline'); },
    () => true,
  );
  assert.deepEqual(result, { payload: '{"old":true}', status: 'STALE' });
});

test('records beyond the stale reserve are not served', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  queries.saveTmdbCache(cacheKey('/movie/7'), '{"old":true}', 24 * HOUR);
  t.mock.timers.setTime(NOW + 24 * HOUR + TMDB_CACHE_STALE_RESERVE_MS + 1);
  const calls = stubFetch(t, () => jsonResponse({ error: 'down' }, 503));
  await expectHttpError(tmdbFetchJson('/movie/7'), 503);
  assert.equal(calls.length, 1);
});

test('a missing token wins over a valid cached record', async (t) => {
  const calls = stubFetch(t, () => jsonResponse({ id: 7 }));
  await tmdbFetchJson('/movie/7');
  queries.saveSettings({ tmdbApiToken: '' });
  await assert.rejects(tmdbFetchJson('/movie/7'), (err: unknown) => {
    assert.ok(err instanceof TmdbTokenMissingError);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('invalid JSON is not cached', async (t) => {
  let responseNumber = 0;
  const calls = stubFetch(t, () => {
    responseNumber += 1;
    return responseNumber === 1 ? jsonResponse('not json') : jsonResponse({ ok: true });
  });
  await assert.rejects(tmdbFetchJson('/movie/7'));
  assert.deepEqual(await tmdbFetchJson('/movie/7'), { ok: true });
  assert.equal(calls.length, 2);
});

test('purge removes only records older than the reserve and clear empties the table', () => {
  queries.saveTmdbCache('valid', '{}', HOUR);
  queries.saveTmdbCache('recent', '{}', -HOUR);
  queries.saveTmdbCache('ancient', '{}', -(TMDB_CACHE_STALE_RESERVE_MS + HOUR));

  assert.equal(queries.purgeTmdbCache(TMDB_CACHE_STALE_RESERVE_MS), 1);
  assert.ok(queries.getTmdbCache('valid'));
  assert.ok(queries.getTmdbCache('recent'));
  assert.equal(queries.getTmdbCache('ancient'), null);

  queries.clearTmdbCache();
  assert.equal(queries.getTmdbCache('valid'), null);
  assert.equal(queries.getTmdbCache('recent'), null);
});

test('proxy reports MISS and HIT and preserves a 404 response', async (t) => {
  let notFound = false;
  const calls = stubFetch(t, () => notFound
    ? jsonResponse({ status_message: 'Not found' }, 404)
    : jsonResponse({ id: 7 }));
  const first = proxyResponse();
  await handleTmdbProxy(proxyRequest('/api/tmdb/movie/7?append_to_response=credits'), first.res);
  assert.equal(first.status(), 200);
  assert.equal(first.headers['x-tmdb-cache'], 'MISS');
  assert.deepEqual(JSON.parse(first.body() as string), { id: 7 });

  const second = proxyResponse();
  await handleTmdbProxy(proxyRequest('/api/tmdb/movie/7?append_to_response=videos'), second.res);
  assert.equal(second.headers['x-tmdb-cache'], 'HIT');
  assert.equal(calls.length, 1);

  notFound = true;
  queries.clearTmdbCache();
  const missing = proxyResponse();
  await handleTmdbProxy(proxyRequest('/api/tmdb/movie/404'), missing.res);
  assert.equal(missing.status(), 404);
  assert.deepEqual(JSON.parse(missing.body() as string), { status_message: 'Not found' });
});

test('proxy keeps the missing-token and network-error contracts', async (t) => {
  queries.saveSettings({ tmdbApiToken: '' });
  const missingToken = proxyResponse();
  await handleTmdbProxy(proxyRequest('/api/tmdb/movie/7'), missingToken.res);
  assert.equal(missingToken.status(), 503);
  assert.deepEqual(missingToken.body(), {
    error: 'tmdb_token_missing',
    message: 'TMDB API token is missing. Configure the TMDB API token in Settings.',
  });

  queries.saveSettings({ tmdbApiToken: TOKEN });
  stubFetch(t, () => { throw new Error('offline'); });
  const network = proxyResponse();
  await handleTmdbProxy(proxyRequest('/api/tmdb/movie/7'), network.res);
  assert.equal(network.status(), 502);
  assert.deepEqual(network.body(), { error: 'tmdb_proxy_error', message: 'offline' });
});

test('settings clear cached TMDB data only when the token changes', () => {
  queries.saveTmdbCache('key', '{}', HOUR);
  saveSettings({ theme: 'dark' });
  assert.ok(queries.getTmdbCache('key'));

  saveSettings({ tmdbApiToken: 'replacement-token' });
  assert.equal(queries.getTmdbCache('key'), null);

  queries.saveTmdbCache('key', '{}', HOUR);
  saveSettings({ tmdbApiToken: '' });
  assert.equal(queries.getTmdbCache('key'), null);
});

test('an older in-flight response cannot repopulate the cache after a token change', async (t) => {
  let releaseOld!: (response: Response) => void;
  const oldResponse = new Promise<Response>((resolve) => { releaseOld = resolve; });
  let callNumber = 0;
  const calls = stubFetch(t, () => {
    callNumber += 1;
    return callNumber === 1 ? oldResponse : jsonResponse({ value: 'new' });
  });
  const pending = tmdbFetchJson('/movie/7');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);

  saveSettings({ tmdbApiToken: 'new-token' });
  releaseOld(jsonResponse({ value: 'old' }));

  assert.deepEqual(await pending, { value: 'new' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get('api_key'), 'new-token');
  assert.deepEqual(await tmdbFetchJson('/movie/7'), { value: 'new' });
  assert.equal(calls.length, 2);
  const record = queries.getTmdbCache(cacheKey('/movie/7'));
  assert.ok(record);
  assert.deepEqual(JSON.parse(record.payload), { value: 'new' });
});

test('invalidation never serves an entry-time stale snapshot', async () => {
  queries.saveTmdbCache('key', '{"old":true}', -1);
  let rejectLoad!: (err: Error) => void;
  const load = new Promise<string>((_, reject) => { rejectLoad = reject; });
  const pending = readThrough('key', HOUR, () => load, () => true);
  const assertion = assert.rejects(pending, (err: unknown) => {
    assert.ok(err instanceof TmdbCacheInvalidatedError);
    return true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  invalidateTmdbCache();
  rejectLoad(new Error('offline'));
  await assertion;
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createServer } from '../src/server.js';

const payload = {
  bot_id: 'fixture-bot',
  event: 'transcription.processed',
  bot_event: 'transcription.processed',
  timestamp: '2026-12-08T10:00:00Z',
};

async function receiver(t) {
  const { app, stats } = createServer();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  async function post(fields = {}, headers = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ ...payload, ...fields }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  return { post, stats };
}

test('acknowledges three deliveries but handles two distinct event IDs', async (t) => {
  const { post, stats } = await receiver(t);
  assert.deepEqual(await post({ event_id: 'evt_a' }), { ok: true });
  assert.deepEqual(await post({ event_id: 'evt_a' }), { ok: true, duplicate: true });
  assert.deepEqual(await post({ event_id: 'evt_b' }), { ok: true });
  assert.deepEqual([stats.received, stats.handled, stats.duplicates], [3, 2, 1]);
});

test('header-only deliveries share identity with the same body ID', async (t) => {
  const { post, stats } = await receiver(t);
  assert.deepEqual(await post({}, { 'X-MeetStream-Event-ID': 'evt_a' }), { ok: true });
  assert.deepEqual(await post({ event_id: 'evt_a' }), { ok: true, duplicate: true });
  assert.deepEqual(await post({}, { 'X-MeetStream-Event-ID': 'evt_b' }), { ok: true });
  assert.deepEqual([stats.handled, stats.duplicates], [2, 1]);
});

test('keeps the legacy no-ID deduplication', async (t) => {
  const { post, stats } = await receiver(t);
  assert.deepEqual(await post(), { ok: true });
  assert.deepEqual(await post(), { ok: true, duplicate: true });
  assert.deepEqual([stats.handled, stats.duplicates], [1, 1]);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createServer } from '../src/server.js';

test('routes account usage and both bot ending envelopes over HTTP', async (t) => {
  const { app, bots, stats } = createServer();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/webhook`;
  async function post(body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    await res.json();
    return res.status;
  }
  await t.test('account events need no bot ID and create no bot record', async () => {
    assert.equal(await post({
      event: 'usage.weekly_summary',
      timestamp: '2026-12-08T10:00:00Z',
      user: { id: 'fixture-user' },
      data: {},
    }), 200);
    assert.equal(bots.size, 0);
    assert.equal(stats.handled, 1);
  });
  await t.test('routes dashboard resent endings with the reported status', async () => {
    for (const [event, status] of [['bot.kicked', 'Stopped'], ['bot.denied', 'Denied']]) {
      assert.equal(await post({ bot_id: event, event, status }), 200);
      assert.equal(bots.get(event).outcome?.reason, event);
      assert.equal(bots.get(event).outcome?.botStatus, status);
    }
  });
  await t.test('preserves ordinary bot endings and still requires a bot ID for lifecycle events', async () => {
    assert.equal(await post({
      bot_id: 'live-ending', event: 'bot.stopped', bot_event: 'bot.notallowed', bot_status: 'NotAllowed',
    }), 200);
    assert.equal(bots.get('live-ending').outcome?.reason, 'bot.notallowed');
    assert.equal(await post({ event: 'bot.inmeeting' }), 400);
  });
});

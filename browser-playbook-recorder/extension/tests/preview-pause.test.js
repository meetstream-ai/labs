import assert from 'node:assert/strict';
import test from 'node:test';
import { previewPause, replay, wait } from '../lib/runner.js';

test('the Preview pause keeps whole seconds from 0 to 10 and reads anything else as 0', () => {
  for (const value of [0, 1, 2, 10]) assert.equal(previewPause(value), value);
  for (const value of [undefined, null, '', '3', 2.5, -1, 11, NaN, Infinity, true, {}, [2]]) assert.equal(previewPause(value), 0);
});

test('a Preview pause rejects at once when Stop came first or comes during it', async () => {
  const stopped = new AbortController();
  stopped.abort('Stopped');
  const started = Date.now();
  await assert.rejects(wait(10_000, stopped.signal), reason => reason === 'Stopped');
  const during = new AbortController();
  setTimeout(() => during.abort('Stopped'), 20);
  await assert.rejects(wait(10_000, during.signal), reason => reason === 'Stopped');
  assert.ok(Date.now() - started < 500);
  await wait(10, new AbortController().signal);
});

test('Continue after a sign-in step waits the Preview pause first, and Stop ends that wait', async () => {
  const run = { tabId: 1, playbook: { steps: [{ type: 'login', name: 'fixture' }] }, index: 1, pause: 1, pauseFirst: true };
  let started = Date.now();
  assert.equal((await replay(run, new AbortController().signal, async () => {})).status, 'finished');
  assert.ok(Date.now() - started >= 950, `Waited ${Date.now() - started} ms.`);
  const stop = new AbortController();
  setTimeout(() => stop.abort('Stopped'), 20);
  started = Date.now();
  assert.equal((await replay(run, stop.signal, async () => {})).status, 'stopped');
  assert.ok(Date.now() - started < 500);
});

test('a wait step pauses its seconds with no page action, is labelled, and Stop ends it promptly', async () => {
  const run = { tabId: 1, playbook: { steps: [{ type: 'wait', seconds: 1 }] }, index: 0 };
  const messages = [];
  let started = Date.now();
  assert.equal((await replay(run, new AbortController().signal, async state => messages.push(state.message))).status, 'finished');
  assert.ok(Date.now() - started >= 950, `Waited ${Date.now() - started} ms.`);
  assert.deepEqual(messages, ['Step 1 of 1: Wait 1 s']);
  const stop = new AbortController();
  setTimeout(() => stop.abort('Stopped'), 20);
  started = Date.now();
  assert.equal((await replay({ ...run, playbook: { steps: [{ type: 'wait', seconds: 10 }] } }, stop.signal, async () => {})).status, 'stopped');
  assert.ok(Date.now() - started < 500);
});

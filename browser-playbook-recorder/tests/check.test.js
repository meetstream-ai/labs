import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { checkPlaybook } from '../src/check.js';
import { findTestChrome } from './helpers/chrome.js';

test('replays all eight step types in Chrome against a local HTTP fixture', async t => {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath } = chrome;
  const launch = options => puppeteer.launch({ ...options, executablePath });

  const html = await readFile(new URL('./fixtures/replay.html', import.meta.url));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const url = 'http://127.0.0.1:' + server.address().port;
  const env = {
    PLAYBOOK_LOGIN_LOCAL_TEST_USERNAME: 'sample-user@example.com',
    PLAYBOOK_LOGIN_LOCAL_TEST_PASSWORD: 'Local-Only-Password-123'
  };
  const messages = [];
  const passed = await checkPlaybook({ name: 'local-replay', description: 'Offline browser test', steps: [
    { type: 'open', url },
    { type: 'click', text: 'Show search' },
    { type: 'type', target: 'Search', text: 'discard' },
    { type: 'click', selector: '#clear' },
    { type: 'type', selector: '#search', text: 'books' },
    { type: 'key', keys: 'Enter' },
    { type: 'wait_for', text: 'Found books' },
    { type: 'scroll', direction: 'down', amount: 'half' },
    { type: 'say', text: 'Looking good' },
    { type: 'login', name: 'missing' },
    { type: 'login', name: 'local-test' },
    { type: 'wait_for', text: 'Signed in' }
  ] }, { env, log: message => messages.push(message), launch });
  const output = messages.join('\n');
  assert.equal(passed, true, output);
  assert.match(output, /Looking good/);
  assert.match(output, /skipped \(no credentials\)/);
  assert.match(output, /login — PASS/);
  for (const value of Object.values(env)) assert.equal(output.includes(value), false);

  const failureLog = [];
  const failed = await checkPlaybook({ name: 'local-failure', description: 'Missing element', steps: [
    { type: 'open', url },
    { type: 'wait_for', selector: '#missing', timeout_ms: 50 }
  ] }, { log: message => failureLog.push(message), launch });
  assert.equal(failed, false);
  assert.match(failureLog.at(-1), /FAIL \(wait target unavailable/);
});

test('uses a 1280 by 720 viewport for replay with the default launcher', async t => {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath } = chrome;
  const launch = puppeteer.launch.bind(puppeteer);
  t.mock.method(puppeteer, 'launch', options => launch({ ...options, executablePath }));

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`
      <!doctype html>
      <style>
        #desktop-action { display: none; }
        @media (min-width: 1280px) and (min-height: 720px) {
          #desktop-action { display: block; }
        }
      </style>
      <button id="desktop-action">Desktop action</button>
    `);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const url = 'http://127.0.0.1:' + server.address().port;
  const messages = [];
  const passed = await checkPlaybook({ name: 'desktop-replay', description: 'Responsive browser test', steps: [
    { type: 'open', url },
    { type: 'wait_for', selector: '#desktop-action', timeout_ms: 500 },
    { type: 'click', selector: '#desktop-action' }
  ] }, { log: message => messages.push(message) });
  assert.equal(passed, true, messages.join('\n'));
});

test('reacquires a replaced click target and clicks its replacement once', async t => {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath } = chrome;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`
      <!doctype html>
      <button id="report" style="position:absolute;left:50px;top:50px">Reports</button>
      <output id="result" data-clicks="0">Click count</output>
      <script>
        const button = document.querySelector('#report');
        const result = document.querySelector('#result');
        button.addEventListener('pointerenter', () => {
          const replacement = button.cloneNode(true);
          replacement.style.left = '300px';
          replacement.addEventListener('click', () => result.dataset.clicks = Number(result.dataset.clicks) + 1);
          button.replaceWith(replacement);
        }, { once: true });
      </script>
    `);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const messages = [];
  const passed = await checkPlaybook({ name: 'replace-target', description: 'Click a re-rendered report', steps: [
    { type: 'open', url: 'http://127.0.0.1:' + server.address().port },
    { type: 'click', text: 'Reports' },
    { type: 'wait_for', selector: '#result[data-clicks="1"]', timeout_ms: 500 }
  ] }, { log: message => messages.push(message), launch: options => puppeteer.launch({ ...options, executablePath }) });
  assert.equal(passed, true, messages.join('\n'));
});

test('times out without clicking when the page never delivers an animation frame', async t => {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath } = chrome;
  const browser = await puppeteer.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => { globalThis.requestAnimationFrame = () => 1; });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
      .end('<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const messages = [];
  const checking = checkPlaybook({ name: 'no-frames', description: 'Offline browser test', steps: [
    { type: 'open', url: 'http://127.0.0.1:' + server.address().port },
    { type: 'click', selector: '#ready' }
  ] }, { log: message => messages.push(message), launch: async () => ({ newPage: async () => page, close: async () => {} }) });
  let timer;
  try {
    const result = await Promise.race([checking, new Promise(resolve => { timer = setTimeout(resolve, 7_000, 'hung'); })]);
    assert.equal(result, false, 'A click that never becomes ready must time out.');
  } finally {
    clearTimeout(timer);
  }
  assert.match(messages.at(-1), /click — FAIL/);
  assert.equal(await page.$eval('#ready', button => button.textContent), 'Ready');
});

test('allows a slow page to open after more than five seconds', async t => {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath } = chrome;
  const server = createServer((_request, response) => {
    const timer = setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html' })
      .end('<button id="ready">Ready</button>'), 5_500);
    response.once('close', () => clearTimeout(timer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const messages = [];
  const passed = await checkPlaybook({ name: 'slow-page', description: 'Open a slow local page', steps: [
    { type: 'open', url: 'http://127.0.0.1:' + server.address().port },
    { type: 'click', selector: '#ready' }
  ] }, { log: message => messages.push(message), launch: options => puppeteer.launch({ ...options, executablePath }) });
  assert.equal(passed, true, messages.join('\n'));
});

test('replays a wait step as a pause with no page action', async () => {
  const messages = [];
  const page = { setDefaultTimeout() {} };
  const started = Date.now();
  const passed = await checkPlaybook({ name: 'wait-step', description: 'Pause only', steps: [{ type: 'wait', seconds: 1 }] },
    { log: message => messages.push(message), launch: async () => ({ newPage: async () => page, close: async () => {} }) });
  assert.equal(passed, true);
  assert.ok(Date.now() - started >= 950, `Waited ${Date.now() - started} ms.`);
  assert.deepEqual(messages, ['1. wait — PASS (waited 1 s)']);
});

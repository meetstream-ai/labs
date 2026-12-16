import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findTestChrome } from '../../tests/helpers/chrome.js';

const extension = fileURLToPath(new URL('../', import.meta.url));
const testOptions = { timeout: 45_000 };

async function setupRunner(t, html) {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const browser = await chrome.puppeteer.launch({
    executablePath: chrome.executablePath, headless: true, pipe: true, enableExtensions: true,
    timeout: 15_000, args: ['--disable-frame-rate-limit', '--host-resolver-rules=MAP api.meetstream.ai ~NOTFOUND']
  });
  t.after(() => browser.close());
  const { id } = await browser.installExtension(extension);

  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const panel = await browser.newPage();
  await panel.goto('chrome-extension://' + id + '/panel.html');
  const tab = await browser.newPage();
  await tab.goto('http://127.0.0.1:' + server.address().port);
  await tab.bringToFront();

  async function start(step) {
    const result = await panel.evaluate(step => chrome.runtime.sendMessage({
      kind: 'runner.start',
      playbook: { name: 'presentation', description: 'Local presentation test', steps: [step] }
    }), step);
    assert.deepEqual(result, { ok: true });
  }
  async function waitForStatus(text) {
    await panel.waitForFunction(async text => ((await chrome.storage.session.get('runner')).runner?.message ?? '').endsWith(text),
      { polling: 50, timeout: 10_000 }, text);
  }
  return { panel, tab, start, waitForStatus };
}

test('a malformed CSS selector is shown in the failed walkthrough status', testOptions, async t => {
  const run = await setupRunner(t, '<!doctype html><input data-testid="a b">');
  if (!run) return;
  const selector = 'input[data-testid=a b]';
  await run.start({ type: 'click', selector });
  await run.waitForStatus('Invalid selector: ' + selector);
  const status = await run.panel.evaluate(async () => (await chrome.storage.session.get('runner')).runner.status);
  assert.equal(status, 'failed');
});

test('the two older highlight switches migrate into one Orange highlight setting', async () => {
  const { migrateHighlight } = await import('../lib/focus-outline.js');
  const migrate = async values => {
    const data = structuredClone(values);
    let writes = 0;
    await migrateHighlight({
      get: async keys => Object.fromEntries(keys.filter(key => key in data).map(key => [key, data[key]])),
      set: async items => { writes++; Object.assign(data, items); },
      remove: async keys => { writes++; for (const key of [keys].flat()) delete data[key]; }
    });
    return { data, writes };
  };
  const pacing = { enabled: true, seconds: 2 };
  assert.deepEqual((await migrate({ focusOutline: false })).data, { orangeHighlight: false });
  // The retired pacing setting goes once its highlight switch has been read.
  assert.deepEqual((await migrate({ presenterPacing: { ...pacing, highlight: false } })).data, { orangeHighlight: false });
  assert.deepEqual((await migrate({ focusOutline: true, presenterPacing: { ...pacing, highlight: true } })).data,
    { orangeHighlight: true });
  assert.deepEqual((await migrate({ focusOutline: true, presenterPacing: { ...pacing, highlight: false } })).data,
    { orangeHighlight: false });
  assert.deepEqual((await migrate({ orangeHighlight: true, focusOutline: false })).data, { orangeHighlight: true });
  // Without a highlight switch there is nothing to migrate; the update cleanup removes the old setting.
  assert.deepEqual(await migrate({ presenterPacing: pacing }), { data: { presenterPacing: pacing }, writes: 0 });
});

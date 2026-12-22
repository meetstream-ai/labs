import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPlaybook } from '../../src/check.js';
import { findTestChrome } from '../../tests/helpers/chrome.js';
import { launchStatus } from '../lib/meet-launch.js';

const extension = fileURLToPath(new URL('../', import.meta.url));

async function launchExtension(t) {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath, branded } = chrome;

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    timeout: 15_000,
    enableExtensions: true,
    args: ['--host-resolver-rules=MAP meetstream.ai ~NOTFOUND,MAP *.meetstream.ai ~NOTFOUND,MAP meet.google.com ~NOTFOUND',
      '--no-proxy-server',
      ...(branded ? [] : [`--load-extension=${extension}`])]
  });
  t.after(() => browser.close());
  // Branded Chrome 137+ uses Puppeteer's unpacked-install API in place of the flag.
  const worker = branded ? null : await browser.waitForTarget(target =>
    target.type() === 'service_worker' && target.url().startsWith('chrome-extension://'), { timeout: 8_000 });
  const extensionId = worker ? new URL(worker.url()).host : (await browser.installExtension(extension)).id;
  return { browser, extensionId };
}

test('Chrome loads the unpacked extension and records a single tab across navigation', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(request.url === '/next' ? '<button id="next">Next page action</button>' : `
      <!doctype html><meta charset="utf-8">
      <section>
        <label for="user">Email</label><input id="user">
        <label for="entry">Entry</label><input id="entry" type="password">
        <label>Remember me <input type="checkbox"></label>
        <button id="submit" type="button">Sign in</button>
      </section>
      <a id="navigate" href="/next">Open next page</a>
      <div style="height: 1600px"></div>`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;

  const panel = await browser.newPage();
  const errors = [];
  const writes = [];
  const agents = [{ AgentConfigID: 'fixture-agent', AgentName: 'Fixture', Mode: 'pipeline',
    Model: { provider: 'openai', model: 'fixture' },
    Agent: { logins: [{ name: 'local-test-login', allowed_domains: ['127.0.0.1'] }] } },
  { AgentConfigID: 'vision-agent', AgentName: 'Vision', Model: { provider: 'openai', model: 'gpt-4o' } },
  { AgentConfigID: 'unspecified-agent', AgentName: 'Unspecified model' },
  { AgentConfigID: 'old-setup-agent', AgentName: 'Old setup', UpdatedAt: 'old-setup-0', Model: { provider: 'openai', model: 'fixture',
    system_prompt: 'Keep this prompt.\n\n[browser-playbook-recorder:my-browser]\nrun\n[/browser-playbook-recorder:my-browser]\n\n' +
      '[browser-playbook-recorder:pacing]\nPause.\n[/browser-playbook-recorder:pacing]\n\n' +
      '[browser-playbook-recorder:recovery]\nRecover.\n[/browser-playbook-recorder:recovery]' }, Agent: { playbooks: [] } }];
  panel.on('pageerror', error => errors.push(error.message));
  await panel.setRequestInterception(true);
  panel.on('request', async request => {
    if (request.url() !== 'https://api.meetstream.ai/api/v1/mia') return request.continue();
    let body = { agent_configs: agents };
    if (request.method() !== 'GET') {
      const payload = JSON.parse(await request.fetchPostData());
      writes.push({ method: request.method(), payload });
      agents.push({ AgentConfigID: 'created-agent', AgentName: payload.agent_name, Agent: payload.agent });
      body = { agent_config_id: 'created-agent' };
    }
    return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.click('#show-record');
  await panel.waitForSelector('#record', { visible: true });
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), true);
  await waitPanelText(panel, '#save-empty', 'Record browser actions, then name and save them as a playbook.');
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  // Every runtime message the side panel receives; sign-in values must never be among them.
  await panel.evaluate(() => {
    globalThis.panelMessages = [];
    chrome.runtime.onMessage.addListener(message => { globalThis.panelMessages.push(message); });
  });
  const started = await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' }));
  assert.deepEqual(started, { ok: true });
  const poll = { polling: 50, timeout: 5_000 };
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording · '), poll);

  await fixture.click('#user');
  await fixture.type('#user', 'demo@example.test');
  await fixture.keyboard.press('Tab');
  await fixture.type('#entry', 'DUMMY_PASSWORD_DO_NOT_CAPTURE');
  await fixture.$eval('#entry', input => { input.type = 'text'; });
  await fixture.click('#submit');
  await fixture.keyboard.down('Control');
  await fixture.keyboard.press('a');
  await fixture.keyboard.up('Control');
  await fixture.mouse.wheel({ deltaY: 400 });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps.some(step => step.type === 'scroll'), poll);

  const unrelated = await browser.newPage();
  await unrelated.goto(`${url}/next`);
  await unrelated.click('#next');
  await fixture.bringToFront();
  await Promise.all([fixture.waitForNavigation(), fixture.click('#navigate')]);
  await fixture.click('#next');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps.some(step =>
    step.selectors?.flat().includes('aria/Next page action')), poll);
  await panel.$eval('#stop', button => button.click());
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'), poll);
  assert.equal(await panel.$eval('#save-empty', hint => hint.hidden), true);
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), false);
  await waitPanelText(panel, '#save-hint', 'Add a playbook name.');
  // The sign-in card names the site and the login choice defaults to a new login named after it.
  assert.equal(await panel.$eval('#sign-in-card', card => card.hidden), false);
  assert.equal(await panel.$eval('#sign-in-site', site => site.textContent), 'This recording signs in to 127.0.0.1.');
  assert.equal(await panel.$eval('#login-help', help => help.textContent), 'Mia signs in with this login.');
  assert.equal(await panel.$eval('#login-help', help => help.hidden), false);
  assert.equal(await panel.$eval('#login', select => select.value), '__new__');
  assert.equal(await panel.$eval('#new-login', input => input.value), '127-0-0-1');
  assert.equal(await panel.$eval('#conversion-error', message => message.textContent), '');
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'local-test-key' }));
  await panel.waitForSelector('#agent option[value="fixture-agent"]', { timeout: 5_000 });
  for (const id of ['vision-agent', 'unspecified-agent']) {
    await panel.select('#agent', id);
    assert.equal(await panel.$eval('#vision-warning', warning => warning.hidden), true);
  }
  await panel.select('#agent', 'fixture-agent');
  const visionWarning = "This agent's model may not be able to see images. MIA needs that to share its screen. You can still save.";
  assert.equal(await panel.$eval('#vision-warning:not([hidden])', warning => warning.textContent), visionWarning);
  // The agent's login for this domain is chosen over the new login.
  assert.equal(await panel.$eval('#login', select => select.value), 'local-test-login');
  assert.equal(await panel.$eval('#login-help', help => help.hidden), false);
  const reviewState = await panel.evaluate(async () => ({
    error: document.querySelector('#conversion-error').textContent,
    eventTypes: (await chrome.storage.session.get('recording')).recording.steps.map(step => [step.type,
      step.selectors?.[0]?.[0] === 'aria/Password' ? 'secret field' : undefined])
  }));
  assert.equal(reviewState.error, '', JSON.stringify(reviewState.eventTypes));
  await panel.bringToFront();
  await panel.waitForSelector('#private-warning:not([hidden])', { timeout: 5_000 });
  // Say steps are gone, and so are the Pacing and Recovery settings; Preview pause stays.
  assert.deepEqual(await panel.evaluate(() => ['add-say', 'add-page-says', 'say-help', 'mia-pacing-line', 'mia-pacing',
    'mia-recovery-line', 'mia-recovery'].map(id => document.getElementById(id))),
  [null, null, null, null, null, null, null]);
  assert.deepEqual(await panel.$$eval('#steps > li', rows => rows.filter(row =>
    row.querySelector(':scope > strong').textContent === 'Say' || [...row.querySelectorAll('option')].some(option => /say/i.test(option.textContent)))), []);
  assert.equal(await panel.$eval('#preview-pause-help', help => help.textContent), 'Slows down Preview only.');
  // Add Wait step works from the keyboard, focuses its labelled seconds field (default 3), and can be edited and moved.
  const stepCount = await panel.$$eval('#steps > li', rows => rows.length);
  await panel.focus('#add-wait');
  await panel.keyboard.press('Enter');
  await panel.waitForFunction(count => document.querySelectorAll('#steps > li').length === count + 1, poll, stepCount);
  assert.deepEqual(await panel.$eval('#steps > li:last-child', row => {
    const input = row.querySelector('label > input');
    return { title: row.querySelector(':scope > strong').textContent, label: input.parentElement.textContent,
      value: input.value, min: input.min, max: input.max, step: input.step, type: input.type, focused: document.activeElement === input };
  }), { title: 'Wait', label: 'Seconds (1–10)', value: '3', min: '1', max: '10', step: '1', type: 'number', focused: true });
  await panel.keyboard.press('Backspace');
  await panel.keyboard.type('5');
  await panel.$eval('#steps > li:last-child button[aria-label^="Move up"]', button => button.click());
  assert.equal(await panel.$eval(`#steps > li:nth-child(${stepCount}) label > input`, input => input.value), '5');
  assert.equal(await panel.$eval(`#steps > li:nth-child(${stepCount}) > strong`, title => title.textContent), 'Wait');
  // Dragging the Wait tile by its handle onto the top half of the first tile moves it first, and Save sends that order.
  assert.equal(await dragStep(panel, stepCount - 1, 0, false), 'drop-before');
  assert.equal(await panel.$eval('#steps > li:first-child > strong', title => title.textContent), 'Wait');
  assert.equal(await panel.$eval('#steps > li:first-child label > input', input => input.value), '5');
  assert.equal(await panel.$eval('#destination', select => select.value), 'new');
  assert.equal(await panel.$eval('#restore', button => button.hidden), true);
  await panel.type('#name', 'Fixture Playbook');
  assert.equal(await panel.$eval('#name-preview:not([hidden])', preview => preview.textContent), 'Saved as: fixture-playbook');
  assert.equal(await panel.$eval('#agent-name', input => input.placeholder), 'fixture-playbook');
  await panel.type('#agent-name', 'New Fixture Agent');
  const setDescription = text => panel.$eval('#description', (field, value) => {
    const before = field.value;
    field.value = value ?? before;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const counter = document.querySelector('#description-count');
    return { before, counter: counter.textContent, state: counter.dataset.state, warning: counter.classList.contains('warning'),
      invalid: field.getAttribute('aria-invalid'), save: document.querySelector('#save').disabled,
      hint: document.querySelector('#save-hint').textContent };
  }, text);
  const tooLong = 'Description is too long: MeetStream accepts up to 500 characters.';
  const over = await setDescription('d'.repeat(501));
  assert.deepEqual({ ...over, before: undefined }, { before: undefined, counter: `501 / 500. ${tooLong}`, state: 'error',
    warning: false, invalid: 'true', save: true, hint: tooLong });
  assert.ok([...over.before].length <= 500, 'the drafted description fits MeetStream');
  assert.deepEqual(await setDescription('d'.repeat(480)).then(({ counter, state, warning, invalid }) => ({ counter, state, warning, invalid })),
    { counter: '480 / 500', state: 'neutral', warning: true, invalid: null });
  await setDescription(over.before);
  assert.equal(await panel.$eval('#description', field => field.getAttribute('aria-invalid')), null);
  assert.equal(await panel.$eval('#save-hint', hint => hint.hidden), true);
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', { timeout: 5_000 });
  await panel.keyboard.press('Escape');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    document.activeElement.id === 'save', poll);
  assert.equal(writes.length, 0);
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', { timeout: 5_000 });
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', poll);
  assert.match(await panel.$eval('#save-status', status => status.textContent), /Playbook saved and verified/);
  assert.equal(await panel.$eval('#save-status', status => status.dataset.state), 'success');
  // The save chose an existing login, so its stored password is not overwritten and the tab is offered instead.
  await panel.waitForSelector('#login-followup:not([hidden])', { timeout: 5_000 });
  assert.equal(await panel.$eval('#password-status', status => status.hidden), true);
  assert.equal(await panel.$eval('#open-logins', button => button.textContent),
    'Open Logins tab to save password for local-test-login');
  assert.equal(await panel.$eval('#open-logins', button => button.hidden), false);
  assert.equal(await panel.$eval('#open-logins', button => button.classList.contains('btn-primary')), true);
  assert.equal(await panel.$eval('#open-logins-why', why => why.textContent),
    'This login is already on the agent. Type the password on the Logins tab to replace the stored one.');
  const loginOpens = await panel.evaluate(() => globalThis.loginOpens ?? []);
  assert.deepEqual(loginOpens, [], 'no handoff for a login that already exists');
  // Clicking the one button opens the tab; there is no second dialog.
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (...args) => args[0].kind === 'login.open'
      ? (globalThis.loginOpens.push(args[0]), Promise.resolve({ ok: true })) : sendMessage(...args);
  });
  await panel.click('#open-logins');
  await waitPanelText(panel, '#password-status', 'Opened the Logins tab.');
  assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false, 'the fallback opens without a dialog');
  assert.equal((await panel.evaluate(() => globalThis.loginOpens)).length, 1);
  // The playbook was saved as a new agent, so its Logins tab is the created agent's, not the template's.
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens.map(({ kind, name, agentId }) => ({ kind, name, agentId }))),
    [{ kind: 'login.open', name: 'local-test-login', agentId: 'created-agent' }]);
  await panel.click('#show-run');
  await panel.select('#run-agent', 'old-setup-agent');
  await panel.waitForSelector('#setup-run-agent:enabled', { ...poll, visible: true });
  await panel.evaluate(() => document.querySelector('#setup-run-agent').click());
  await panel.waitForSelector('#confirm[open]', poll);
  assert.equal(await panel.$eval('#confirm-action', button => button.textContent), 'Set up agent');
  assert.equal(await panel.$eval('#confirm-count', node => node.textContent),
    'Remove the old My Browser playbook instructions from the system prompt and keep chat input enabled. ' +
    'Also removes the old pacing/recovery lines from the system prompt.');
  await panel.keyboard.press('Escape');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    document.activeElement.id === 'setup-run-agent', poll);
  await panel.click('#show-record');
  assert.deepEqual(writes.map(write => write.method), ['POST']);
  assert.equal(writes[0].payload.agent_name, 'New Fixture Agent');
  const savedSteps = writes[0].payload.agent.playbooks[0].steps;
  assert.deepEqual(savedSteps[0], { type: 'wait', seconds: 5 });
  assert.equal(savedSteps.filter(step => step.type === 'wait').length, 1);
  assert.deepEqual(writes[0].payload.agent.tools, ['screen']);
  assert.deepEqual(writes[0].payload.agent.logins, [{ name: 'local-test-login', allowed_domains: ['127.0.0.1'] }]);
  assert(!JSON.stringify(writes).includes('DUMMY_PASSWORD'));
  const panelMessages = await panel.evaluate(() => JSON.stringify(globalThis.panelMessages));
  assert.match(panelMessages, /recorder\.step/);
  assert(!panelMessages.includes('DUMMY_PASSWORD'));
  await panel.select('#destination', 'existing');
  assert.equal(await panel.$eval('#restore', button => button.hidden), false);
  assert.equal(await panel.$eval('#vision-warning:not([hidden])', warning => warning.textContent), visionWarning);

  const result = await panel.evaluate(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { recording, review: convertForReview(recording, 'local-test-login'), ui: document.body.innerText };
  });
  const { steps } = result.recording;
  assert.deepEqual(steps[0], { type: 'navigate', url: `${url}/` });
  assert(steps.some(step => step.type === 'change' && step.value === 'demo@example.test'));
  assert.deepEqual(steps.filter(step => step.type === 'change' && step.selectors[0][0] === 'aria/Password'),
    [{ type: 'change', selectors: [['aria/Password']], value: '' }]);
  assert(steps.some(step => step.type === 'navigate' && step.url === `${url}/next`));
  assert.equal(steps.filter(step => step.selectors?.flat().includes('aria/Next page action')).length, 1);
  assert(result.review.steps.some(step => step.type === 'login' && step.name === 'local-test-login'));
  assert(result.review.steps.some(step => step.type === 'key' && step.keys === 'Control+a'));
  assert(!JSON.stringify(result).includes('DUMMY_PASSWORD_DO_NOT_CAPTURE'));
  // The sign-in is held only under one session key, for the dashboard prefill.
  const stored = await panel.evaluate(async () => ({
    session: await chrome.storage.session.get(null), local: await chrome.storage.local.get(null)
  }));
  assert.equal(stored.session.pendingCredential?.password, 'DUMMY_PASSWORD_DO_NOT_CAPTURE');
  assert.equal(stored.session.pendingCredential?.username, 'demo@example.test');
  assert.equal(stored.session.pendingCredential?.paired, true);
  assert(!JSON.stringify({ ...stored.session, pendingCredential: undefined }).includes('DUMMY_PASSWORD'));
  assert(!JSON.stringify(stored.local).includes('DUMMY_PASSWORD'));
  assert.deepEqual(errors, []);
});

// A stopped recording with one sign-in on example.test, saved to an agent with no login for that domain.
async function openSignInPanel(t, credential) {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument(() => {
    globalThis.agentWrites = [];
    globalThis.failWrite = false;
    const agents = [{ AgentConfigID: 'sign-in-agent', AgentName: 'Sign-in agent', UpdatedAt: 'initial',
      Mode: 'pipeline', Model: { provider: 'openai', model: 'fixture' },
      Agent: { logins: [{ name: 'other-login', allowed_domains: ['elsewhere.test'] }], playbooks: [] } }];
    globalThis.fixtureAgents = agents;
    globalThis.fetch = async (url, request) => {
      if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected fixture request.');
      if (request.method === 'GET') return Response.json({ agent_configs: agents });
      const body = JSON.parse(request.body);
      if (request.method === 'POST') {
        globalThis.agentWrites.push(body);
        agents.push({ AgentConfigID: 'created-agent', AgentName: body.agent_name, UpdatedAt: 'created',
          Mode: body.mode, Model: body.model, Agent: body.agent });
        return Response.json({ agent_config_id: 'created-agent' });
      }
      if (request.method !== 'PUT' || body.agent_config_id !== agents[0].AgentConfigID) {
        throw new Error('Unexpected fixture write.');
      }
      if (globalThis.failWrite) throw new Error('Fixture write failed.');
      agents[0].Agent = body.agent;
      agents[0].UpdatedAt = 'saved';
      globalThis.agentWrites.push(body);
      return new Response(null, { status: 200 });
    };
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.evaluate(credential => chrome.storage.session.set({
    recording: { id: 'sign-in-recording', active: false, title: 'Sign-in fixture', passwordFields: ['#password'],
      steps: [
        { type: 'navigate', url: 'https://example.test/sign-in' },
        { type: 'change', selectors: [['aria/Email']], value: 'demo@example.test' },
        { type: 'change', selectors: [['aria/Password']], value: '' },
        { type: 'click', selectors: [['aria/Sign in']] }
      ] },
    ...(credential ? { pendingCredential: credential } : {})
  }), credential);
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'sign-in-fixture-key' }));
  await panel.reload();
  await panel.waitForSelector('#agent option[value="sign-in-agent"]', storedStep);
  await panel.click('#show-record');
  await panel.select('#destination', 'existing');
  await panel.select('#agent', 'sign-in-agent');
  await panel.type('#name', 'sign-in-demo');
  return { panel, writes: () => panel.evaluate(() => globalThis.agentWrites) };
}

const heldCredential = expiresAt => ({ username: 'demo@example.test', password: 'DUMMY_HANDOFF_ONLY',
  paired: true, recordingId: 'sign-in-recording', field: '#password', expiresAt });

test('saves a sign-in playbook and waits for separate password approval before opening Logins', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  // The sign-in card names the site and the login defaults to a new one named after it.
  assert.equal(await panel.$eval('#sign-in-card', card => card.hidden), false);
  assert.equal(await panel.$eval('#sign-in-site', site => site.textContent), 'This recording signs in to example.test.');
  assert.equal(await panel.$eval('#login-help', help => help.textContent), 'Mia signs in with this login.');
  assert.equal(await panel.$eval('#login', select => select.value), '__new__');
  assert.equal(await panel.$eval('#new-login', input => input.value), 'example-test');
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => message.kind === 'login.open'
      ? (globalThis.loginOpens.push(message), Promise.resolve({ ok: true })) : sendMessage(message);
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 30_000) return schedule(callback, delay, ...args);
      globalThis.finishSaveTimeout = () => callback(...args);
      return 0;
    };
  });

  // Cancelling the playbook save opens nothing.
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert(!(await panel.$eval('#confirm-count', node => node.textContent)).includes('DUMMY_HANDOFF_ONLY'));
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open, storedStep);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  assert.equal(await panel.$eval('#login-followup', followup => followup.hidden), true);
  assert.equal(await panel.$eval('#save-status', status => status.textContent), '');
  assert.equal(await panel.$eval('#password-status', status => status.hidden), true);

  // A save whose write fails keeps the password back too.
  await panel.evaluate(() => { globalThis.failWrite = true; });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await panel.waitForSelector('#save-status[data-state="error"]', storedStep);
  assert.match(await panel.$eval('#save-status', status => status.textContent), /MeetStream PUT request failed\./);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  assert.equal(await panel.$eval('#login-followup', followup => followup.hidden), true);
  assert.deepEqual(await writes(), []);

  // The verified playbook save alone never authorizes the dashboard password write.
  await panel.evaluate(() => { globalThis.failWrite = false; });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
  assert.equal(await panel.$eval('#save-status', status => status.textContent), 'Playbook saved and verified.');
  await panel.waitForFunction(() => document.querySelector('#confirm').open || globalThis.loginOpens.length, storedStep);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  await waitPanelText(panel, '#confirm-title', 'Save recorded password?');
  assert.match(await panel.$eval('#confirm-count', node => node.textContent), /replace the password other agents use/i);
  await panel.click('#confirm-action');
  await panel.waitForSelector('#login-followup:not([hidden])', storedStep);
  await waitPanelText(panel, '#password-status', 'Opening the Logins tab…');
  assert.equal(await panel.$eval('#password-status', status => status.dataset.state), 'waiting');
  assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false);
  assert.equal(await panel.$eval('#open-logins', button => button.hidden), true);
  assert.equal(await panel.$eval('#record', button => button.disabled), true);
  const opens = await panel.evaluate(() => globalThis.loginOpens);
  assert.equal(opens.length, 1, 'login.open is sent exactly once');
  assert.deepEqual({ ...opens[0], requestId: typeof opens[0].requestId }, { kind: 'login.open', name: 'example-test',
    agentId: 'sign-in-agent', recordingId: 'sign-in-recording', ownerRecordingId: 'sign-in-recording',
    requestId: 'string' });
  assert.equal((await writes()).length, 1);
  assert.deepEqual((await writes())[0].agent.logins[1], { name: 'example-test', kind: 'password',
    start_url: 'https://example.test/sign-in', allowed_domains: ['example.test'] });
  assert(!JSON.stringify(await writes()).includes('DUMMY_HANDOFF_ONLY'));
  assert(!(await panel.evaluate(() => document.body.innerText)).includes('DUMMY_HANDOFF_ONLY'));
  await panel.evaluate(() => globalThis.finishSaveTimeout());
  await waitPanelText(panel, '#password-status', 'The save could not be confirmed. Check the Logins tab.');
  assert.equal(await panel.$eval('#password-status', status => status.dataset.state), 'error');
  assert.equal(await panel.$eval('#record', button => button.disabled), false);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), opens, 'still one handoff after the timeout');
});

test('keeps the recorded password back when the New login name is already on the agent', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  assert.equal(await panel.$eval('#login', select => select.value), '__new__');
  // The login appears on the agent after the panel listed it; the save reads the agent again.
  await panel.evaluate(() => globalThis.fixtureAgents[0].Agent.logins.push({ name: 'example-test', kind: 'password',
    allowed_domains: ['example.test'] }));
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => message.kind === 'login.open'
      ? (globalThis.loginOpens.push(message), Promise.resolve({ ok: true })) : sendMessage(message);
  });
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert.equal(await panel.$eval('#confirm-count', node => node.textContent), 'Playbooks 0 → 1');
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
  assert.equal((await writes()).length, 1);
  assert.deepEqual((await writes())[0].agent.logins.map(login => login.name), ['other-login', 'example-test']);
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.equal(await panel.$eval('#open-logins-why', why => why.textContent),
    'This login is already on the agent. Type the password on the Logins tab to replace the stored one.');
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), [], 'no automatic handoff to an existing login');
});

test('cancelling password approval keeps the verified playbook and the held password', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => {
      if (message.kind !== 'login.open') return sendMessage(message);
      globalThis.loginOpens.push(message);
      return Promise.resolve({ error: 'Unexpected login.open' });
    };
  });
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#confirm-title', 'Save recorded password?');
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  assert.equal((await writes()).length, 1);
  assert.equal(await panel.evaluate(async () =>
    (await chrome.storage.session.get('pendingCredential')).pendingCredential?.recordingId), 'sign-in-recording');
});

for (const [destination, collision] of [['existing', 'before confirmation'], ['new', 'after the dialog opens']]) {
  test(`keeps the password back when another agent uses the login name ${collision}`, { timeout: 45_000 }, async t => {
    const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
    if (!run) return;
    const { panel, writes } = run;
    if (destination === 'new') {
      await panel.select('#destination', 'new');
      await panel.type('#agent-name', 'Sign-in copy');
    }
    await panel.evaluate(() => {
      globalThis.loginOpens = [];
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = message => {
        if (message.kind !== 'login.open') return sendMessage(message);
        globalThis.loginOpens.push(message);
        return Promise.resolve({ error: 'Unexpected login.open' });
      };
      globalThis.addSharedLogin = () => globalThis.fixtureAgents.push({
        AgentConfigID: 'another-agent', AgentName: 'Another agent',
        Agent: { logins: [{ name: 'Example-Test' }], playbooks: [] }
      });
    });
    if (destination === 'existing') await panel.evaluate(() => globalThis.addSharedLogin());
    await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
    await panel.click('#save');
    await panel.waitForSelector('#confirm[open]', storedStep);
    if (destination === 'new') await panel.evaluate(() => globalThis.addSharedLogin());
    const confirmation = await panel.$eval('#confirm-count', node => node.textContent);
    assert.equal(confirmation.includes('review and confirm saving the password'), destination === 'new');
    await panel.click('#confirm-action');
    await panel.waitForSelector('#save-status[data-state="success"]', storedStep);
    await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
    assert.match(await panel.$eval('#open-logins-why', why => why.textContent), /another agent uses this login name/i);
    assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
    assert.equal(await panel.evaluate(async () =>
      (await chrome.storage.session.get('pendingCredential')).pendingCredential?.recordingId), 'sign-in-recording');
    assert.equal((await writes()).length, 1);
    assert.ok((await writes())[0].agent.logins.some(login => login.name === 'example-test'));
  });
}

test('keeps the password back when the account login-name check fails', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => {
      if (message.kind !== 'login.open') return sendMessage(message);
      globalThis.loginOpens.push(message);
      return Promise.resolve({ error: 'Unexpected login.open' });
    };
    const fetchAgents = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (url, request) => request.method === 'GET' && ++reads === 2
      ? Promise.resolve(new Response(null, { status: 503 })) : fetchAgents(url, request);
  });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert.match(await panel.$eval('#confirm-count', node => node.textContent), /Could not check whether another agent/);
  await panel.click('#confirm-action');
  await panel.waitForSelector('#save-status[data-state="success"]', storedStep);
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.match(await panel.$eval('#open-logins-why', node => node.textContent), /Could not check whether another agent/);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  assert.equal((await writes()).length, 1);
});

test('does not hand over a newer recording’s password for a save confirmed on an earlier one', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => message.kind === 'login.open'
      ? (globalThis.loginOpens.push(message), Promise.resolve({ ok: true })) : sendMessage(message);
  });
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert.match(await panel.$eval('#confirm-count', node => node.textContent), /review and confirm saving the password for example-test/);
  // Another recording with its own captured password finishes while the dialog is open.
  await panel.evaluate(() => chrome.storage.session.get('recording').then(({ recording }) => chrome.storage.session.set({
    recording: { ...recording, id: 'second-recording' },
    pendingCredential: { username: 'second@example.test', password: 'SECOND_DUMMY_ONLY', paired: true,
      recordingId: 'second-recording', field: '#password', expiresAt: Date.now() + 60_000 } })));
  // Let the panel apply the storage change before confirming.
  await new Promise(resolve => setTimeout(resolve, 500));
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
  // The save keeps the confirmed login and steps, and the newer password is not handed over.
  assert.deepEqual((await writes())[0].agent.logins.map(login => login.name), ['other-login', 'example-test']);
  assert.ok((await writes())[0].agent.playbooks[0].steps.some(step => step.type === 'login' && step.name === 'example-test'));
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.equal(await panel.$eval('#open-logins-why', why => why.textContent),
    'A new recording started before the password was handed over. Type it on the Logins tab.');
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
});

test('refuses password handoff when the recording changes during the held-password check', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel, writes } = run;
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    let checks = 0;
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => {
      if (message.kind === 'login.held' && ++checks === 2) {
        return new Promise(resolve => { globalThis.finishHeldCheck = resolve; });
      }
      if (message.kind === 'login.open') {
        globalThis.loginOpens.push(message);
        return Promise.resolve({ error: 'Unexpected login.open' });
      }
      return sendMessage(message);
    };
  });
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => typeof globalThis.finishHeldCheck === 'function', storedStep);
  await panel.evaluate(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    await chrome.storage.session.set({
      recording: { ...recording, id: 'replacement-recording', notice: 'Replacement recording' }
    });
  });
  await waitPanelText(panel, '#recording-status', 'Replacement recording');
  await panel.evaluate(() => globalThis.finishHeldCheck({ held: true }));
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  assert.equal(await panel.$eval('#open-logins', button => button.dataset.loginName), 'example-test');
  assert.ok((await writes())[0].agent.playbooks[0].steps.some(step => step.type === 'login' && step.name === 'example-test'));
});

test('offers the Open Logins tab button when the dashboard tab fails to open after a save', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() + 60_000));
  if (!run) return;
  const { panel } = run;
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => message.kind === 'login.open'
      ? (globalThis.loginOpens.push(message), Promise.resolve({ error: 'No tab.' })) : sendMessage(message);
  });
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.click('#save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
  await waitPanelText(panel, '#confirm-title', 'Save recorded password?');
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#password-status', 'The Logins tab did not open.');
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.equal(await panel.$eval('#open-logins', button => button.textContent), 'Open Logins tab to save password for example-test');
  assert.equal(await panel.$eval('#save-status', status => status.textContent), 'Playbook saved and verified.');
  assert.equal((await panel.evaluate(() => globalThis.loginOpens)).length, 1);
});

test('offers the Logins tab when no recorded password can be handed over', { timeout: 45_000 }, async t => {
  const run = await openSignInPanel(t, heldCredential(Date.now() - 60_000));
  if (!run) return;
  const { panel } = run;
  await panel.evaluate(() => {
    globalThis.loginOpens = [];
    globalThis.sessionReads = [];
    globalThis.messageKinds = [];
    const get = chrome.storage.session.get.bind(chrome.storage.session);
    chrome.storage.session.get = (...args) => {
      globalThis.sessionReads.push(JSON.stringify(args[0] ?? null));
      return get(...args);
    };
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = message => {
      globalThis.messageKinds.push(message.kind);
      return message.kind === 'login.open'
        ? (globalThis.loginOpens.push(message), Promise.resolve({ ok: true })) : sendMessage(message);
    };
  });
  const save = async () => {
    await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
    await panel.click('#save');
    await panel.waitForSelector('#confirm[open]', storedStep);
    const count = await panel.$eval('#confirm-count', node => node.textContent);
    await panel.click('#confirm-action');
    await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
    return count;
  };
  // An expired capture is not handed over: one button explains why.
  assert(!(await save()).includes('review and confirm saving the password'));
  await waitPanelText(panel, '#password-status', '');
  await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
  assert.equal(await panel.$eval('#open-logins', button => button.textContent),
    'Open Logins tab to save password for example-test');
  assert.equal(await panel.$eval('#open-logins', button => button.classList.contains('btn-primary')), true);
  assert.equal(await panel.$eval('#open-logins-why', why => why.textContent),
    'The recorded password expired after 10 minutes. Type it on the Logins tab.');
  assert.equal(await panel.$eval('#password-status', status => status.hidden), true);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
  await panel.click('#open-logins');
  await waitPanelText(panel, '#password-status', 'Opened the Logins tab.');
  assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false, 'the fallback opens without a dialog');
  assert.equal((await panel.evaluate(() => globalThis.loginOpens)).length, 1);
  assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens.map(({ kind, name, agentId }) => ({ kind, name, agentId }))),
    [{ kind: 'login.open', name: 'example-test', agentId: 'sign-in-agent' }]);

  // A capture that was never held falls back the same way.
  await panel.evaluate(() => chrome.storage.session.remove('pendingCredential'));
  assert(!(await save()).includes('review and confirm saving the password'));
  await waitPanelText(panel, '#open-logins-why', 'The recorded password was not captured. Type it on the Logins tab.');
  assert.equal(await panel.$eval('#open-logins', button => button.textContent),
    'Open Logins tab to save password for example-test');
  assert.equal((await panel.evaluate(() => globalThis.loginOpens)).length, 1);

  // The captured password never enters the panel: it asks the worker only whether one is still held.
  assert.deepEqual((await panel.evaluate(() => globalThis.sessionReads)).filter(read => read.includes('pendingCredential')), []);
  assert.ok((await panel.evaluate(() => globalThis.messageKinds)).includes('login.held'));
  const panelSource = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  assert(!panelSource.includes('pendingCredential'), 'only the background worker names the captured password');
});

test('opens the saved agent’s Logins tab when a new agent was created without a usable password',
  { timeout: 45_000 }, async t => {
    const run = await openSignInPanel(t, heldCredential(Date.now() - 60_000));
    if (!run) return;
    const { panel, writes } = run;
    // Saving as a new agent copies the login from the template the save started from.
    await panel.select('#destination', 'new');
    await panel.type('#agent-name', 'Sign-in copy');
    await panel.evaluate(() => {
      globalThis.loginOpens = [];
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = message => message.kind === 'login.open'
        ? (globalThis.loginOpens.push(message), Promise.resolve({ ok: true })) : sendMessage(message);
    });
    await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
    await panel.click('#save');
    await panel.waitForSelector('#confirm[open]', storedStep);
    assert.equal(await panel.$eval('#confirm-title', title => title.textContent), 'Create a new agent?');
    assert(!(await panel.$eval('#confirm-count', node => node.textContent)).includes('review and confirm saving the password'));
    await panel.click('#confirm-action');
    await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', storedStep);
    assert.equal((await writes()).length, 1, 'the new agent was created');
    await panel.waitForSelector('#open-logins:not([hidden])', storedStep);
    assert.equal(await panel.$eval('#open-logins', button => button.textContent),
      'Open Logins tab to save password for example-test');
    await waitPanelText(panel, '#open-logins-why',
      'The recorded password expired after 10 minutes. Type it on the Logins tab.');
    assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens), []);
    await panel.click('#open-logins');
    await waitPanelText(panel, '#password-status', 'Opened the Logins tab.');
    // The saved agent, not the template agent the save started from.
    assert.equal(await panel.$eval('#agent', select => select.value), 'sign-in-agent');
    assert.deepEqual(await panel.evaluate(() => globalThis.loginOpens.map(({ kind, name, agentId }) => ({ kind, name, agentId }))),
      [{ kind: 'login.open', name: 'example-test', agentId: 'created-agent' }]);
  });

for (const [group, placement] of [['form', 'outside'], ['section', 'outside'], ['section', 'inside']]) {
  test(`a newsletter email ${placement} the sign-in ${group} leaves the capture unpaired`, { timeout: 45_000 }, async t => {
    const loaded = await launchExtension(t);
    if (!loaded) return;
    const { browser, extensionId } = loaded;
    const newsletter = '<aside><label>Newsletter email <input id="newsletter" type="email"></label></aside>';
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
        <main>
          <${group}><label>Username <input id="user"></label>
            <label>Password <input id="password" type="password"></label>
            <button type="button" id="sign-in">Sign in</button>
            ${placement === 'inside' ? newsletter : ''}
          </${group}>
          ${placement === 'outside' ? newsletter : ''}
        </main>`);
    });
    server.listen(0, '127.0.0.1');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, 'listening');

    const panel = await browser.newPage();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    const fixture = await browser.newPage();
    await fixture.goto(`http://127.0.0.1:${server.address().port}/`);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
    await fixture.type('#user', 'demo@example.test');
    await fixture.type('#newsletter', 'newsletter@example.test');
    await fixture.type('#password', 'fixture-only');
    await fixture.click('#sign-in');

    await panel.waitForFunction(async () => {
      const { pendingCredential } = await chrome.storage.session.get('pendingCredential');
      return pendingCredential?.username === 'newsletter@example.test' && pendingCredential.paired === false;
    }, { polling: 50, timeout: 5_000 });
  });
}

test('records and replays a dashboard with client-side routing, late controls and repeated Edit buttons',
  { timeout: 45_000 }, async t => {
    const loaded = await launchExtension(t);
    if (!loaded) return;
    const { browser, extensionId } = loaded;
    const html = await readFile(new URL('./fixtures/dashboard.html', import.meta.url));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${server.address().port}/`;
    const panel = await browser.newPage();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    const fixture = await browser.newPage();
    await fixture.goto(url);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });

    await fixture.click('#reports');
    await fixture.waitForSelector('#region', { visible: true });
    await fixture.click('#region');
    await fixture.click('[role=option]:nth-child(2) span');
    await fixture.click('#accounts tr:nth-child(2) button');
    const endState = page => page.evaluate(() => ({
      route: location.pathname,
      selected: document.querySelector('#selected').value,
      edited: document.querySelector('#edited').value
    }));
    const expected = { route: '/reports', selected: 'South', edited: 'Account two' };
    assert.deepEqual(await endState(fixture), expected);
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Edit')),
    { polling: 50, timeout: 5_000 });
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    const playbook = await panel.evaluate(async () => {
      const { recording } = await chrome.storage.session.get('recording');
      const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
      return { name: 'reports', description: 'Update account reports', steps: convertForReview(recording).steps };
    });

    // Reuse the browser but keep the fresh replay tab open for end-state assertions.
    const replay = await browser.newPage();
    const messages = [];
    const passed = await checkPlaybook(playbook, {
      launch: async () => ({ newPage: async () => replay, close: async () => {} }),
      log: message => messages.push(message)
    });
    assert.equal(passed, true, messages.join('\n'));
    assert.deepEqual(await endState(replay), expected);
    assert.deepEqual(playbook.steps.filter(step => step.type === 'open'), [{ type: 'open', url }]);
    assert.deepEqual(playbook.steps[2], { type: 'wait_for', text: 'Choose region' });
    assert.deepEqual(playbook.steps[3], { type: 'click', text: 'Choose region' });
    const edit = playbook.steps.at(-1);
    assert.equal(edit.type, 'click');
    assert.equal(edit.text, undefined);
    assert.equal(await fixture.$eval(edit.selector, element => element.closest('tr').rowIndex), 1);
  });

test('records icon-only video controls by their class or label, not their position, and replays them',
  { timeout: 45_000 }, async t => {
    const loaded = await launchExtension(t);
    if (!loaded) return;
    const { browser, extensionId } = loaded;
    // Modeled on dreamteam.ai/product: a Pause/Play toggle and a replay link, both icon-only with href="#".
    // A page link with a unique class but a repeated href keeps its position path, so it still converts to open.
    const html = `<!doctype html><meta charset="utf-8"><title>Demo</title>
      <style>[role=button] { display: inline-block; width: 30px; height: 30px; background: #333 }</style>
      <nav><a href="/other">Other</a><a href="/next" class="nav_link">Next</a></nav>
      <section><a href="#" class="w-inline-block">Top</a></section>
      <section><div class="walk_stage">
        <a role="button" aria-label="Pause" aria-pressed="false" href="#" class="walk_pause w-inline-block"><img alt=""></a>
        <a role="button" aria-label="Play this again" href="#" class="w-inline-block"><img alt=""></a>
        <output id="state">playing</output><output id="replays">0</output>
      </div></section>
      <footer><a href="/next">Next</a></footer>
      <script>
        const toggle = document.querySelector('.walk_pause');
        toggle.addEventListener('click', event => {
          event.preventDefault();
          const paused = toggle.getAttribute('aria-pressed') !== 'true';
          toggle.setAttribute('aria-pressed', paused);
          toggle.setAttribute('aria-label', paused ? 'Play' : 'Pause');
          state.value = paused ? 'paused' : 'playing';
        });
        document.querySelector('[aria-label="Play this again"]').addEventListener('click', event => {
          event.preventDefault();
          replays.value = Number(replays.value) + 1;
        });
      </script>`;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${server.address().port}/`;
    const panel = await browser.newPage();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    const fixture = await browser.newPage();
    await fixture.goto(url);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });

    await fixture.click('.walk_pause');
    await fixture.click('[aria-label="Play this again"]');
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .filter(step => step.type === 'click').length === 2, { polling: 50, timeout: 5_000 });
    await fixture.click('.nav_link');
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .some(step => step.type === 'navigate' && step.url.endsWith('/next')), { polling: 50, timeout: 5_000 });
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    const { steps, report } = await panel.evaluate(async () => {
      const { recording } = await chrome.storage.session.get('recording');
      const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
      return convertForReview(recording);
    });
    assert.deepEqual(steps, [
      { type: 'open', url },
      { type: 'click', selector: 'a.walk_pause' },
      { type: 'click', selector: 'a[aria-label="Play this again"]' },
      { type: 'open', url: url + 'next' }
    ]);
    assert.equal(report.some(line => line.includes('position')), false);
    steps.pop();

    const replay = await browser.newPage();
    const messages = [];
    const passed = await checkPlaybook({ name: 'video', description: 'Pause and replay the demo', steps }, {
      launch: async () => ({ newPage: async () => replay, close: async () => {} }),
      log: message => messages.push(message)
    });
    assert.equal(passed, true, messages.join('\n'));
    assert.deepEqual(await replay.evaluate(() => [state.value, replays.value]), ['paused', '1']);
  });

async function startReportsRecording(t) {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const html = await readFile(new URL('./fixtures/reports.html', import.meta.url));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });

  await fixture.click('nav a');
  await panel.waitForFunction(async route => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === route),
  { polling: 50, timeout: 5_000 }, new URL('/reports?tab=all', url).href);
  return { browser, fixture, panel, url };
}

async function stopReportsRecording(panel) {
  return panel.evaluate(async () => {
    const result = await chrome.runtime.sendMessage({ kind: 'recorder.stop' });
    if (!result.ok) throw new Error(result.error);
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { name: 'export-reports', description: 'Export reports as CSV', steps: convertForReview(recording).steps };
  });
}

test('replays generated-ID controls by text across chained History API updates', { timeout: 45_000 }, async t => {
  const recording = await startReportsRecording(t);
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  await fixture.waitForSelector('main button', { visible: true });
  await fixture.click('main button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Export CSV')),
  { polling: 50, timeout: 5_000 });
  const playbook = await stopReportsRecording(panel);

  const replay = await browser.newPage();
  const messages = [];
  const passed = await checkPlaybook(playbook, {
    launch: async () => ({ newPage: async () => replay, close: async () => {} }),
    log: message => messages.push(message)
  });
  assert.equal(passed, true, JSON.stringify({ steps: playbook.steps, messages }, null, 2));
  assert.equal(replay.url(), new URL('/reports?tab=all', url).href);
  assert.equal(await replay.$eval('output', output => output.value), 'CSV exported');
  for (const selector of ['nav a', 'main button']) {
    assert.notEqual(await replay.$eval(selector, element => element.id),
      await fixture.$eval(selector, element => element.id));
  }
  assert.deepEqual(playbook.steps, [
    { type: 'open', url },
    { type: 'click', text: 'Reports' },
    { type: 'wait_for', text: 'Export CSV' },
    { type: 'click', text: 'Export CSV' }
  ]);
});

test('records a typed address-bar navigation and browser Back as separate opens', { timeout: 45_000 }, async t => {
  const recording = await startReportsRecording(t);
  if (!recording) return;
  const { fixture, panel, url } = recording;
  const destination = new URL('/typed-destination', url).href;
  const session = await fixture.createCDPSession();
  await Promise.all([
    fixture.waitForNavigation(),
    session.send('Page.navigate', { url: destination, transitionType: 'typed' })
  ]);
  await panel.waitForFunction(async next => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === next), { polling: 50, timeout: 5_000 }, destination);
  const reports = new URL('/reports?tab=all', url).href;
  await fixture.goBack();
  await panel.waitForFunction(async previous => {
    const last = (await chrome.storage.session.get('recording')).recording.steps.at(-1);
    return last.type === 'navigate' && last.url === previous;
  }, { polling: 50, timeout: 5_000 }, reports);
  const playbook = await stopReportsRecording(panel);
  assert.deepEqual(playbook.steps.filter(step => step.type === 'open'), [
    { type: 'open', url },
    { type: 'open', url: destination },
    { type: 'open', url: reports }
  ]);
});

async function startLocalRecording(t, respond, path = '/', host = '127.0.0.1') {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    respond(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = new URL(path, `http://${host}:${server.address().port}`).href;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  return { browser, fixture, panel, url };
}

const storedStep = { polling: 50, timeout: 5_000 };

// Drags step tile `from` onto tile `to` with HTML5 drag events, dropping in its top or bottom half; returns the indicator class.
const dragStep = (panel, from, to, after) => panel.evaluate((from, to, after) => {
  const rows = document.querySelectorAll('#steps > li');
  const dataTransfer = new DataTransfer();
  const fire = (target, type, clientY = 0) =>
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientY }));
  const { top, bottom } = rows[to].getBoundingClientRect();
  const handle = rows[from].querySelector('.drag-handle');
  if (!handle.draggable || !fire(handle, 'dragstart')) return 'not draggable';
  fire(rows[to], 'dragover', after ? bottom - 2 : top + 2);
  const indicator = [...rows[to].classList].filter(name => name.startsWith('drop-')).join(' ');
  fire(rows[to], 'drop');
  fire(handle, 'dragend');
  return indicator;
}, from, to, after);

test('saves clicks by a stable name, a named ancestor, then position, and keeps a page link opening its page',
  { timeout: 45_000 }, async t => {
    const html = `<!doctype html><meta charset="utf-8"><title>Selector fixture</title>
      <style>
        button, a, #stage div, .plain div, .hz-cut, .hz-cut img {
          display: inline-block; width: 40px; height: 40px;
        }
      </style>
      <button id="named-action" aria-label="Named action"><img alt=""></button>
      <div id="stage"><section><div></div></section><article><div></div></article></div>
      <div class="plain"><div><div></div></div><div><div></div></div></div>
      <div id="cards"><div class="hz-cut"><img alt="Raj, the RevOps teammate"></div>
        <div class="hz-cut"><img alt="Other teammate"></div></div>
      <nav><a href="/next"><img alt=""></a><a href="/next"><img alt=""></a></nav>`;
    const run = await startLocalRecording(t, (request, response) => response.end(
      request.url === '/next' ? '<p>Next page</p>' : html));
    if (!run) return;
    const { fixture, panel, url } = run;
    await fixture.click('#named-action');
    await fixture.click('#stage section > div');
    await fixture.click('.plain > div:first-child > div');
    await fixture.click('#cards .hz-cut:first-child');
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .filter(step => step.type === 'click').length === 4, storedStep);

    const clicks = (await recordedSteps(panel)).filter(step => step.type === 'click');
    // Own id beats the aria label; the unnamed child uses the named ancestor; the plain tree keeps positions.
    assert.equal(clicks[0].selectors.at(-1)[0], '#named-action');
    assert.equal(clicks[1].selectors.at(-1)[0], '#stage > section > div');
    assert.match(clicks[2].selectors.at(-1)[0], /:nth-of-type\(/);
    // A hero card with only an image alt is named by that alt, not by its position.
    assert.equal(clicks[3].selectors[0][0], 'aria/Raj, the RevOps teammate');

    // An icon-only page link with a repeated href keeps its position path, so it still opens its page.
    await Promise.all([fixture.waitForNavigation(), fixture.click('nav a:first-child')]);
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/next'), storedStep);
    const pageClick = (await recordedSteps(panel)).filter(step => step.type === 'click').at(-1);
    assert.match(pageClick.selectors.at(-1)[0], /a:nth-of-type\(1\)$/);

    const { playbook, report } = await stopLocalRecording(panel);
    assert.deepEqual(playbook.steps.filter(step => step.type === 'click'), [
      { type: 'click', selector: '#named-action' },
      { type: 'click', selector: '#stage > section > div' },
      { type: 'click', selector: clicks[2].selectors.at(-1)[0] },
      { type: 'click', text: 'Raj, the RevOps teammate' }
    ]);
    assert.ok(report.some(line => line.includes('position')), report.join('\n'));
    assert.deepEqual(playbook.steps.at(-1), { type: 'open', url: new URL('/next', url).href });
  });

test('a control named only by its image alt keeps its own selector so Preview can find it', { timeout: 45_000 }, async t => {
  const loaded = await startLocalRecording(t, (_request, response) => response.end(
    '<button id="start" style="width: 40px; height: 40px"><img alt="Start demo" width="20" height="20"></button>'));
  if (!loaded) return;
  const { fixture, panel } = loaded;
  await fixture.click('#start');
  await waitForSteps(panel, 2);
  const { playbook } = await stopLocalRecording(panel);
  assert.deepEqual(playbook.steps[1], { type: 'click', selector: '#start' });
});

test('recording ignores plain key events and continues recording real input', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(
    '<label for="entry">Entry</label><input id="entry"><button>Finish</button>'));
  if (!run) return;
  const { fixture, panel, url } = run;
  const errors = [];
  fixture.on('pageerror', error => errors.push(error.message));
  await fixture.$eval('#entry', input => {
    input.dispatchEvent(new Event('keydown', { bubbles: true }));
    input.dispatchEvent(new Event('keyup', { bubbles: true }));
  });
  await panel.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      // The recorder listens in this same isolated world. Keep Chrome's trusted flag
      // while removing KeyboardEvent methods to exercise its handler's type check.
      for (const type of ['keydown', 'keyup']) {
        window.addEventListener(type, event => {
          if (event.isTrusted && event.key === 'Escape') Object.setPrototypeOf(event, Event.prototype);
        }, { capture: true });
      }
    } });
  }, url);
  await fixture.focus('#entry');
  await fixture.keyboard.press('Escape');
  await fixture.type('#entry', 'recorded after plain keys');
  await fixture.keyboard.press('Tab');
  await fixture.click('button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Finish')), storedStep);
  const { playbook } = await stopLocalRecording(panel);
  assert.deepEqual(playbook.steps.map(step => step.type), ['open', 'type', 'key', 'click']);
  assert.equal(playbook.steps[1].text, 'recorded after plain keys');
  assert.deepEqual(errors, []);
});

async function stopWithinTwoSeconds(panel) {
  return panel.evaluate(async () => {
    const started = performance.now();
    let timer;
    try {
      const reply = await Promise.race([
        chrome.runtime.sendMessage({ kind: 'recorder.stop' }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Stop did not reply within 2 seconds')), 2_000);
        })
      ]);
      const elapsed = performance.now() - started;
      const { recording } = await chrome.storage.session.get('recording');
      return { reply, elapsed, active: recording.active,
        routes: recording.steps.filter(step => step.type === 'navigate').map(step => new URL(step.url).pathname) };
    } finally {
      clearTimeout(timer);
    }
  });
}

test('Stop replies after rapid link and direct navigation and retains both destinations', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => {
    response.end('<button id="click">Record click</button><a id="next" href="/next">Open next</a>');
  });
  if (!run) return;
  const { fixture, panel, url } = run;
  await fixture.click('#click');
  await Promise.all([fixture.waitForNavigation(), fixture.click('#next')]);
  await fixture.goto(new URL('/direct', url).href);
  const result = await stopWithinTwoSeconds(panel);
  assert.deepEqual(result.reply, { ok: true });
  assert(result.elapsed < 2_000, 'Stop response took ' + result.elapsed + ' ms');
  assert.equal(result.active, false);
  assert.deepEqual(result.routes, ['/', '/next', '/direct']);
});

test('recording reattaches after a busy page loads and Stop still replies promptly', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (request, response) => {
    response.end(request.url === '/slow' ? `
      <script>
        const end = performance.now() + 2000;
        while (performance.now() < end) {}
      </script>
      <button id="ready">Slow page ready</button>` : '<a id="next" href="/slow">Open slow page</a>');
  });
  if (!run) return;
  const { fixture, panel } = run;
  await Promise.all([fixture.waitForNavigation(), fixture.click('#next')]);
  // Allow Chrome's cross-document activation to finish before clicking.
  await fixture.click('#ready');
  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.active && recording.steps.some(step => step.selectors?.flat().includes('aria/Slow page ready'));
  }, storedStep);
  const stopped = await stopWithinTwoSeconds(panel);
  assert.deepEqual(stopped.reply, { ok: true });
  assert.equal(stopped.active, false);
  assert(stopped.elapsed < 2_000, 'Stop response took ' + stopped.elapsed + ' ms');
});

test('a text input masked on focus before typing becomes a sign-in password', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <label>Email <input id="user" type="email"></label>
      <label>Password <input id="entry" type="text" value="Password"
        onfocus="this.type = 'password'; this.value = ''"></label>
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { fixture, panel } = run;
  const password = 'fixture-masked-on-focus';
  await fixture.type('#user', 'demo@example.test');
  await fixture.type('#entry', password);
  await fixture.click('button');
  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.steps.some(step => step.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password');
  }, storedStep);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async password => {
    const { recording, pendingCredential } = await chrome.storage.session.get(['recording', 'pendingCredential']);
    return {
      kept: pendingCredential?.paired === true && pendingCredential.password === password &&
        pendingCredential.username === 'demo@example.test',
      leaked: JSON.stringify(recording.steps).includes(password),
      changes: recording.steps.filter(step => step.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password')
    };
  }, password);
  assert.deepEqual(result, { kept: true, leaked: false, changes: [
    { type: 'change', selectors: [['aria/Password']], value: '' }
  ] });
});

test('adding 500 rows during recording leaves ordinary inputs usable and passwords redacted', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) =>
    response.end('<div id="rows"></div><button id="done">Done</button>'));
  if (!run) return;
  const { fixture, panel } = run;
  const elapsed = await fixture.$eval('#rows', async root => {
    const rows = document.createDocumentFragment();
    for (let index = 0; index < 500; index++) {
      const row = document.createElement('div');
      row.innerHTML = `<label>Shipping address <input name="shipping_address" id="shipping-${index}"></label>
        <label>Entry <input id="entry-${index}"></label>`;
      rows.append(row);
    }
    rows.lastElementChild.querySelector('#entry-499').type = 'password';
    const started = performance.now();
    root.append(rows);
    await new Promise(resolve => setTimeout(resolve, 0));
    return performance.now() - started;
  });
  assert(elapsed < 1_000, 'Recorder took ' + elapsed + ' ms to process inserted rows');
  const password = 'fixture-large-page-secret';
  await fixture.$eval('#entry-499', element => { element.type = 'text'; });
  await fixture.type('#entry-499', password);
  await fixture.type('#shipping-499', '42 Fixture Street');
  await fixture.click('#done');
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async password => {
    const { recording } = await chrome.storage.session.get('recording');
    return { leaked: JSON.stringify(recording).includes(password),
      changes: recording.steps.filter(step => step.type === 'change').map(step => [step.selectors[0][0], step.value]) };
  }, password);
  assert.deepEqual(result, { leaked: false, changes: [
    ['aria/Password', ''], ['aria/Shipping address', '42 Fixture Street']
  ] });
});

test('only the real password is paired when a recording also contains a one-time code', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <input id="user" type="email" aria-label="Email">
      <input id="password" type="password">
      <input id="code" type="password" autocomplete="one-time-code">
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { panel, fixture } = run;
  const code = '987654';
  const password = 'local-fixture-password';
  const username = 'fixture@example.test';
  async function stopAndInspect() {
    const reply = await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' }));
    assert.deepEqual(reply, { ok: true });
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'),
      storedStep);
    return panel.evaluate(async ({ code, password, username }) => {
      const { credentialKey, hasSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(['recording', credentialKey]);
      const { recording } = values;
      const credential = values[credentialKey];
      const serialized = JSON.stringify(recording);
      return { signIn: hasSignIn(recording), loginSuggested: Boolean(document.querySelector('#login option[value="__new__"]')),
        hasCredential: Boolean(credential), pairsPassword: credential?.paired === true &&
          credential.username === username && credential.password === password,
        hasPlaintext: serialized.includes(code) || serialized.includes(password),
        changes: recording.steps.filter(step => step.type === 'change' && step.value === '')
          .map(step => step.selectors[0][0]) };
    }, { code, password, username });
  }

  await fixture.type('#user', username);
  await fixture.type('#code', code);
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { signIn: false, loginSuggested: false,
    hasCredential: false, pairsPassword: false, hasPlaintext: false, changes: ['aria/Secret'] });

  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  await fixture.$eval('form', form => form.reset());
  await fixture.type('#user', username);
  await fixture.type('#password', password);
  await fixture.type('#code', code);
  await fixture.$eval('#password', input => {
    input.autocomplete = 'one-time-code';
    input.value = '';
  });
  await fixture.type('#password', code);
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { signIn: true, loginSuggested: true,
    hasCredential: true, pairsPassword: true, hasPlaintext: false, changes: ['aria/Password', 'aria/Secret', 'aria/Secret'] });
});

test('unmasking passwords before typing keeps their values out of recording storage', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <input id="entry" type="password">
    <button id="show" onclick="document.getElementById('entry').type = 'text'">Show password</button>`));
  if (!run) return;
  const { fixture, panel } = run;
  const values = ['fixture-first-value', 'fixture-second-value', 'fixture-third-value'];

  await fixture.click('#show');
  await fixture.type('#entry', values[0]);
  await fixture.click('#show');

  // The mutation batch sees the input as text. The old type identifies it as a password.
  await fixture.evaluate(() => {
    const field = document.createElement('input');
    field.id = 'second-entry';
    field.type = 'password';
    document.body.append(field);
    field.type = 'text';
  });
  await fixture.type('#second-entry', values[1]);
  await fixture.click('#show');

  await fixture.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'widget';
    host.attachShadow({ mode: 'open' });
    document.body.append(host);
  });
  await fixture.evaluate(() => {
    const field = document.createElement('input');
    field.type = 'password';
    document.querySelector('#widget').shadowRoot.append(field);
    field.type = 'text';
  });
  await fixture.type('#widget >>> input', values[2]);
  await fixture.click('#show');

  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.steps.filter(step => step.type === 'change').length === 3;
  }, storedStep);
  const stored = await panel.evaluate(async values => {
    const session = await chrome.storage.session.get(null);
    const local = await chrome.storage.local.get(null);
    const serialized = JSON.stringify({ session, local });
    return { leaked: values.some(value => serialized.includes(value)),
      changes: session.recording.steps.filter(step => step.type === 'change').map(step => [step.selectors, step.value]) };
  }, values);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  assert.deepEqual(stored, { leaked: false, changes: Array.from({ length: 3 }, () => [[['aria/Password']], '']) });
});

test('password inputs named cvv, otp or pin never pair with a cardholder name', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <label>Cardholder name <input id="holder"></label>
      <input id="entry" type="password" name="cvv">
      <button id="toggle-entry" type="button" onclick="const field = document.getElementById('entry');
        field.type = field.type === 'password' ? 'text' : 'password';
        field.removeAttribute('name');
        field.removeAttribute('autocomplete');">Toggle visibility</button>
      <button id="continue" type="button">Continue</button>
    </form>`));
  if (!run) return;
  const { fixture, panel } = run;
  const code = '987654';
  for (const scenario of [
    { name: 'cvv' }, { name: 'otp' }, { name: 'pin' }, { name: 'otpCode' }, { name: 'otp', toggle: true },
    { name: 'otp', autocomplete: 'one-time-code', type: 'text', toggle: true }
  ]) {
    if (scenario.name !== 'cvv') {
      await fixture.$eval('form', (form, { name, type = 'password', autocomplete = '' }) => {
        form.reset();
        const field = form.querySelector('#entry');
        field.name = name;
        field.type = type;
        field.autocomplete = autocomplete;
      }, scenario);
      assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
    }
    await fixture.type('#holder', 'Fixture Name');
    if (scenario.toggle) await fixture.click('#toggle-entry');
    await fixture.click('#entry');
    await fixture.type('#entry', code);
    await fixture.click('#continue');
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'),
      storedStep);
    const result = await panel.evaluate(async code => {
      const { credentialKey, hasSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(null);
      return { hasCredential: Boolean(values[credentialKey]), hasPlaintext: JSON.stringify(values).includes(code),
        signIn: hasSignIn(values.recording), loginSuggested: Boolean(document.querySelector('#login option[value="__new__"]')),
        focus: values.recording.steps.find(step => step.type === 'click' && step.redacted === true)?.selectors,
        changes: values.recording.steps.filter(step => step.type === 'change' && step.redacted === true) };
    }, code);
    assert.deepEqual(result, { hasCredential: false, hasPlaintext: false, signIn: false, loginSuggested: false,
      focus: [['aria/Secret'], ['form > input:not([type=submit i], [type=button i], [type=reset i], [type=image i])']],
      changes: [{ type: 'change', selectors: [['aria/Secret']], value: '', redacted: true }] }, JSON.stringify(scenario));
  }
});

async function stopLocalRecording(panel, login) {
  return panel.evaluate(async loginName => {
    const result = await chrome.runtime.sendMessage({ kind: 'recorder.stop' });
    if (!result.ok) throw new Error(result.error);
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    const { steps, report } = convertForReview(recording, loginName);
    return { playbook: { name: 'local-fixture', description: 'Local recorder regression', steps }, report };
  }, login ?? null);
}

const routeStartPage = `<a id="child" href="/child" target="_blank" rel="noopener">Open child</a>
  <button id="popup" onclick="window.open('/child')">Open popup</button>
  <button id="blank" onclick="window.open('about:blank')">Open blank</button>
  <button id="back" onclick="this.textContent = 'Returned'">Back action</button>`;
const routeChildPage = '<button id="child-action" onclick="this.textContent = \'Child clicked\'">Child action</button>';
const panelPress = (panel, id) => panel.$eval('#' + id, button => button.click());
const recordedSteps = panel => panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording.steps);
const waitForSteps = (panel, count) => panel.waitForFunction(async count =>
  (await chrome.storage.session.get('recording')).recording?.steps.length === count, storedStep, count);
const otherTabNotice = 'Only the recorded tab is captured. Go back to it to keep recording.';

test('a link that opens a new tab is saved as opening its page in the same tab, and other tabs are not recorded',
  { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : routeStartPage));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
    await fixture.click('#child');
    const child = await (await target).page();
    await waitForSteps(panel, 2);
    await panel.waitForFunction(text => document.querySelector('#other-tab-notice').textContent === text,
      storedStep, otherTabNotice);
    await child.waitForSelector('#child-action');
    await child.click('#child-action');
    await fixture.bringToFront();
    await panel.waitForFunction(() => document.querySelector('#other-tab-notice').textContent === '', storedStep);
    await fixture.click('#back');
    await waitForSteps(panel, 3);
    const steps = await recordedSteps(panel);
    assert.deepEqual(steps.map(step => [step.type, step.url ?? '']), [['navigate', url], ['navigate', childUrl], ['click', '']]);
    assert.equal(JSON.stringify(steps).includes('child-action'), false);
    assert.match(await panel.$eval('#recording-status', node => node.textContent), /^Recording · 3 captured steps$/);

    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    await panelPress(panel, 'show-record');
    await panel.waitForSelector('#steps li', storedStep);
    assert.deepEqual(await panel.$$eval('#steps li strong', titles => titles.map(title => title.textContent)),
      ['Open page', 'Open page', 'Click']);
    assert.equal(await panel.$eval('#other-tab-notice', node => node.textContent), '');
  });

test('a tab a page script opens saves its click as opening that page, or warns when the page is unknown',
  { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : routeStartPage));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const popup = browser.waitForTarget(candidate => candidate.url() === childUrl);
    await fixture.click('#popup');
    await popup;
    await panel.waitForFunction(async childUrl => {
      const { recording } = await chrome.storage.session.get('recording');
      return recording.steps.at(-1)?.type === 'navigate' && recording.steps.at(-1).url === childUrl;
    }, storedStep, childUrl);
    await fixture.bringToFront();
    await fixture.click('#blank');
    await panel.waitForFunction(async () => {
      const { recording } = await chrome.storage.session.get('recording');
      return recording.steps.at(-1)?.opensTab === true;
    }, storedStep);
    assert.deepEqual((await recordedSteps(panel)).map(step => step.type), ['navigate', 'navigate', 'click']);

    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    await panelPress(panel, 'show-record');
    await panel.waitForSelector('#steps li', storedStep);
    assert.deepEqual(await panel.$$eval('#steps li strong', titles => titles.map(title => title.textContent)),
      ['Open page', 'Open page', 'Click']);
    assert.ok((await panel.$$eval('#report-lines li', items => items.map(item => item.textContent)))
      .some(line => line.includes("This link opened a new tab. MIA's browser has one tab; re-record it so it opens in the same tab.")));
  });

async function replayLocal(browser, playbook, env = {}) {
  const context = await browser.createBrowserContext();
  const replay = await context.newPage();
  const messages = [];
  const passed = await checkPlaybook(playbook, {
    env,
    launch: async () => ({ newPage: async () => replay, close: async () => {} }),
    log: message => messages.push(message)
  });
  assert.equal(passed, true, messages.join('\n'));
  assert.equal(messages.filter(message => /— PASS \(/.test(message)).length, playbook.steps.length);
  return replay;
}

for (const login of [false, true]) {
  for (const submit of ['click', 'Enter']) {
    test(`replays a redirected ${login ? 'sign-in' : 'form'} POST submitted by ${submit}`,
      { timeout: 45_000 }, async t => {
        const html = await readFile(new URL('./fixtures/form-submit.html', import.meta.url));
        const recording = await startLocalRecording(t, (request, response) => {
          if (request.url === '/submit' && request.method === 'POST') {
            request.resume();
            return response.writeHead(302, { Location: '/confirmed', 'Set-Cookie': 'submitted=yes; Path=/' }).end();
          }
          if (request.url === '/confirmed') {
            if (!request.headers.cookie?.includes('submitted=yes')) return response.writeHead(403).end();
            return response.end('<button id="finish">Finish form</button><output></output>' +
              '<script>document.querySelector("button").onclick = () => document.querySelector("output").value = "Submitted";</script>');
          }
          response.end(html);
        }, login ? '/signin' : '/plain');
        if (!recording) return;
        const { browser, fixture, panel, url } = recording;
        const visits = await panel.evaluateHandle(() => {
          const results = [];
          chrome.webNavigation.onCommitted.addListener(details => {
            if (details.frameId === 0 && new URL(details.url).pathname === '/confirmed') {
              results.push([details.transitionType, details.transitionQualifiers]);
            }
          });
          return results;
        });
        const username = 'offline@example.test';
        await fixture.focus('#username');
        await fixture.type('#username', username);
        const password = 'LOCAL_FORM_FIXTURE_ONLY';
        if (login) {
          await fixture.keyboard.press('Tab');
          await fixture.type('#password', password);
        }
        await Promise.all([fixture.waitForNavigation(), submit === 'click'
          ? fixture.click('form button') : fixture.keyboard.press('Enter')]);
        await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
          .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/confirmed'), storedStep);
        assert.deepEqual(await visits.jsonValue(), [['form_submit', ['server_redirect']]]);
        await fixture.click('#finish');
        await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
          .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Finish form')), storedStep);
        const { playbook, report } = await stopLocalRecording(panel, login ? 'form-test' : undefined);
        assert(!JSON.stringify({ playbook, report }).includes(password));
        const replay = await replayLocal(browser, playbook, login
          ? { PLAYBOOK_LOGIN_FORM_TEST_USERNAME: username, PLAYBOOK_LOGIN_FORM_TEST_PASSWORD: password }
          : {});
        assert.equal(await replay.$eval('output', output => output.value), 'Submitted');
        const formSteps = login ? [{ type: 'login', name: 'form-test' }] : [
          { type: 'type', target: 'Username', text: username, ...(submit === 'Enter' ? { submit: true } : {}) },
          ...(submit === 'click' ? [{ type: 'click', text: 'Continue' }] : [])
        ];
        assert.deepEqual(playbook.steps, [
          { type: 'open', url }, ...formSteps, { type: 'click', text: 'Finish form' }
        ]);
      });
  }
}

test('replays one click that updates the fragment and then redirects', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/fragment-redirect.html', import.meta.url));
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.url === '/relay') return response.writeHead(302, { Location: '/reports' }).end();
    if (request.url === '/reports') {
      return response.end('<button>Show report</button><output></output>' +
        '<script>document.querySelector("button").onclick = () => document.querySelector("output").value = "Report visible";</script>');
    }
    response.end(html);
  });
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  const visits = await panel.evaluateHandle(origin => {
    const results = [];
    const capture = kind => details => {
      const url = new URL(details.url);
      if (details.frameId === 0 && url.origin === origin) {
        results.push({ kind, type: details.transitionType, qualifiers: details.transitionQualifiers });
      }
    };
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(capture('fragment'));
    chrome.webNavigation.onCommitted.addListener(capture('commit'));
    return results;
  }, new URL(url).origin);
  await fixture.click('a');
  await fixture.waitForSelector('button', { visible: true });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/reports'), storedStep);
  const [fragment, redirect] = await visits.jsonValue();
  assert.deepEqual(fragment, { kind: 'fragment', type: 'link', qualifiers: [] });
  assert.equal(redirect.kind, 'commit');
  assert.equal(redirect.type, 'link');
  assert(redirect.qualifiers.includes('client_redirect'), JSON.stringify(redirect));

  await fixture.click('button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Show report')), storedStep);
  const { playbook } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.equal(await replay.$eval('output', output => output.value), 'Report visible');
  assert.deepEqual(playbook.steps, [
    { type: 'open', url }, { type: 'click', text: 'Reports' }, { type: 'click', text: 'Show report' }
  ]);
});

test('keeps a client redirect without a click as an open', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/fragment-redirect.html', import.meta.url));
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.url === '/relay') return response.writeHead(302, { Location: '/reports' }).end();
    response.end(request.url === '/reports' ? '<output>Report visible</output>' : html);
  }, '/automatic');
  if (!recording) return;
  const { browser, panel, url } = recording;
  const destination = new URL('/reports', url).href;
  await panel.waitForFunction(async target => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === target), storedStep, destination);
  const { playbook } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.equal(await replay.$eval('output', output => output.textContent), 'Report visible');
  assert.deepEqual(playbook.steps, [{ type: 'open', url }, { type: 'open', url: destination }]);
});

test('replays typing in a late placeholder-only field and a standalone focus click', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/search-focus.html', import.meta.url));
  const recording = await startLocalRecording(t, (_request, response) => response.end(html));
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  await fixture.click('button');
  await fixture.waitForSelector('#search', { visible: true });
  await fixture.click('#search');
  await fixture.type('#search', 'building status');
  await fixture.click('#filter');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Narrow results')), storedStep);

  const { playbook, report } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.deepEqual(await replay.evaluate(() => ({
    query: document.querySelector('output').value,
    focused: document.activeElement.id
  })), { query: 'building status', focused: 'filter' });
  assert(report.some(line => /click.*focus-only/i.test(line)));
  assert.deepEqual(playbook.steps, [
    { type: 'open', url },
    { type: 'click', text: 'Open search' },
    { type: 'wait_for', selector: '#search' },
    { type: 'type', target: 'Search for dashboards and folders', text: 'building status' },
    { type: 'click', selector: '#filter' }
  ]);
});

async function setupRunner(t, playbook, respond, {
  allowSetup = false, otherPlaybooks = [], otherAgents = [], systemPrompt = 'Keep this prompt.'
} = {}) {
  const extension = await launchExtension(t);
  if (!extension) return;
  const { browser, extensionId } = extension;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(await respond(request.url));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const saved = {
    name: 'local-runner', description: 'Offline runner test',
    steps: playbook.map(step => step.type === 'open' ? { ...step, url: new URL(step.url, base).href } : step)
  };
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument((playbooks, canSetUp, additionalAgents, prompt) => {
    let revision = 0;
    let agent = {
      AgentConfigID: 'fixture-agent', AgentName: 'Fixture', UpdatedAt: 'fixture-0',
      Model: { provider: 'fixture', system_prompt: prompt }, Agent: { playbooks }
    };
    globalThis.fetch = async (url, options) => {
      if (url === 'https://api.meetstream.ai/api/v1/mia') {
        if (options?.method === 'GET') return Response.json({ agent_configs: [agent, ...additionalAgents] });
        if (options?.method === 'PUT' && canSetUp) {
          const body = JSON.parse(options.body);
          // A playbook save to an agent without the old My Browser block sends no model.
          if (body.agent_config_id === agent.AgentConfigID && body.agent) {
            globalThis.fixturePuts = (globalThis.fixturePuts ?? 0) + 1;
            agent = { ...agent, Model: body.model ?? agent.Model, Agent: body.agent, UpdatedAt: 'fixture-' + ++revision };
            return new Response(null, { status: 200 });
          }
        }
      }
      throw new Error('Unexpected request in the local runner test.');
    };
  }, [saved, ...otherPlaybooks], allowSetup, otherAgents, systemPrompt);
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
  await panel.waitForSelector('#run-agent option[value="fixture-agent"]');
  await panel.select('#run-agent', 'fixture-agent');
  await panel.select('#run-playbook', '0');
  const tab = await browser.newPage();
  await tab.goto(base);
  await tab.bringToFront();
  const press = id => panel.evaluate(id => document.getElementById(id).click(), id);
  const message = kind => panel.evaluate((kind, playbook) => chrome.runtime.sendMessage({ kind, playbook }), kind, saved);
  // The worker runs the playbook as Preview does; a refused request is the run's status.
  let refused = '';
  const control = async kind => {
    refused = (await message(kind))?.error ?? '';
  };
  const runner = () => panel.evaluate(async () => (await chrome.storage.session.get('runner')).runner);
  const status = async (text, timeout = storedStep.timeout) => {
    const read = async () => refused || (await runner())?.message || '';
    const deadline = Date.now() + timeout;
    let actual = await read();
    while (!actual.includes(text) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, storedStep.polling));
      actual = await read();
    }
    assert.ok(actual.includes(text), `Expected "${text}", got "${actual}".`);
  };
  // A playbook that starts with an open step runs in a tab of its own.
  let before = [];
  const replayTab = async () => (await browser.pages()).find(page => !before.includes(page)) ?? tab;
  const start = async () => {
    before = await browser.pages();
    await control('runner.start');
  };
  return { browser, panel, tab, base, press, status, message, runner, replayTab,
    start, stop: () => control('runner.stop'), resume: () => control('runner.continue') };
}

test('video player steps replay: split menu text, timeline seek, and no-op Exit fullscreen and Pause', { timeout: 45_000 }, async t => {
  // Mirrors the Mux player on dreamteam.ai: "Speed 1×" is two spans; "0:39" is the timeline hover time.
  const run = await setupRunner(t, [
    { type: 'click', text: 'Speed 1×' }, { type: 'click', text: '0:39' },
    { type: 'click', text: 'Exit fullscreen' }, { type: 'click', text: 'Pause' }
  ], () => `<video></video>
    <div role="menuitem" onclick="document.body.dataset.speed = 'open'"><span>Speed</span><span>1×</span></div>
    <button aria-label="Pause" hidden>II</button>`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.speed), 'open');
  assert.equal(await run.tab.evaluate(() => document.querySelector('video').currentTime), 39);
});

test('a single-tab replay keeps a new-tab link in the same tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', text: 'Try it' }, { type: 'wait_for', text: 'Editor ready' }
  ], url => url === '/editor' ? '<p>Editor ready</p>' : '<a href="/editor" target="_blank"><span>Try it</span></a>');
  if (!run) return;
  const before = (await run.browser.pages()).length;
  await run.start();
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).pathname, '/editor');
  assert.equal((await run.browser.pages()).length, before);
});

test('text clicks reach a labelled control inside a web component shadow root', { timeout: 45_000 }, async t => {
  // Mirrors Mux player: the Mute button lives in a shadow root and its only text is a hidden tooltip.
  const run = await setupRunner(t, [{ type: 'click', text: 'Mute' }], () => `
    <media-box></media-box>
    <script>
      customElements.define('media-box', class extends HTMLElement {
        constructor() {
          super();
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<button aria-label="Mute" style="width:36px;height:36px">' +
            '<span style="display:block;width:0;height:0;overflow:hidden">Mute</span></button>';
          root.querySelector('button').onclick = () => { document.body.dataset.muted = 'yes'; };
        }
      });
    </script>`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.muted), 'yes');
});

test('a video player control in a shadow root records a state-free selector with a warning, and Preview clicks it',
  { timeout: 45_000 }, async t => {
    // Mirrors Video.js v10 on dreamteam.ai: <video> slotted into <video-skin>, whose shadow root holds a hover-only
    // <media-mute-button> with a generated id and a Mute/Unmute label. <save-box> is a shadow button with no media.
    const html = `<!doctype html><meta charset="utf-8">
      <video-skin><video></video></video-skin><save-box></save-box>
      <script>
        customElements.define('video-skin', class extends HTMLElement {
          constructor() {
            super();
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = '<style>.controls { opacity: 0 } :host(:hover) .controls { opacity: 1 }' +
              ' media-mute-button { display: inline-block; width: 36px; height: 36px }</style><slot></slot>' +
              '<div class="controls"><media-mute-button role="button" aria-label="Mute" id="vjs-' +
              Math.random().toString(36).slice(2) + '-trigger"></media-mute-button></div>';
            const mute = root.querySelector('media-mute-button');
            mute.onclick = () => {
              const video = this.querySelector('video');
              video.muted = !video.muted;
              mute.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
            };
          }
        });
        customElements.define('save-box', class extends HTMLElement {
          constructor() {
            super();
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = '<button id="gen-' + Math.random().toString(36).slice(2) + '">Save</button>';
            root.querySelector('button').onclick = () => { document.body.dataset.saved = 'yes'; };
          }
        });
      </script>`;
    const loaded = await startLocalRecording(t, (_request, response) => response.end(html));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    await fixture.hover('video-skin');
    await fixture.click('pierce/media-mute-button');
    await fixture.click('pierce/button');
    await waitForSteps(panel, 3);
    const recorded = await recordedSteps(panel);
    assert.deepEqual(recorded[1], { type: 'click', selectors: [['aria/Mute'], ['media-mute-button']], preferCss: true, playerControl: true });
    assert.equal(recorded[2].playerControl, undefined);
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    const { steps, report } = await panel.evaluate(async () => {
      const { recording } = await chrome.storage.session.get('recording');
      const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
      return convertForReview(recording);
    });
    assert.deepEqual(steps, [{ type: 'open', url }, { type: 'click', selector: 'media-mute-button' }, { type: 'click', text: 'Save' }]);
    assert.match(report[1], /video player's built-in control/);
    assert.doesNotMatch(report[2], /video player/);

    // Preview opens a fresh copy (new id, Mute label, controls not hovered) and still mutes it.
    const before = await browser.pages();
    assert.deepEqual(await panel.evaluate(steps => chrome.runtime.sendMessage({ kind: 'runner.start',
      playbook: { name: 'preview', description: '', steps }, pause: 0 }), steps), { ok: true });
    await panel.waitForFunction(async () => (await chrome.storage.session.get('runner')).runner?.message === 'Finished', storedStep);
    const replay = (await browser.pages()).find(page => !before.includes(page));
    assert.deepEqual(await replay.evaluate(() => [document.querySelector('video').muted, document.body.dataset.saved]), [true, 'yes']);
  });

test('a click on a control named only by a data attribute with a colon is still recorded', { timeout: 45_000 }, async t => {
  const loaded = await startLocalRecording(t, (_request, response) => response.end(
    '<button data-ui:action="save" style="width: 40px; height: 40px"><svg width="20" height="20"></svg></button>'));
  if (!loaded) return;
  const { fixture, panel } = loaded;
  await fixture.click('button');
  await waitForSteps(panel, 2);
  assert.deepEqual((await recordedSteps(panel))[1].selectors, [[String.raw`button[data-ui\:action="save"]`]]);
});

test('selector clicks use the visible match when an earlier copy is hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: 'nav a' }], () => `
    <nav><a href="#desktop" style="display:none" onclick="document.body.dataset.hit = 'hidden'">Home</a>
    <a href="#mobile" onclick="document.body.dataset.hit = 'visible'">Home</a></nav>`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.hit), 'visible');
});

test('save destination shows before recording and Preview replays the unsaved draft in a fresh tab',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }], () =>
      '<button id="ready" onclick="document.title = \'clicked\'">Ready</button>');
    if (!run) return;
    const { browser, panel, tab } = run;
    await panel.bringToFront();
    await panel.click('#show-record');
    assert.equal(await panel.$eval('#save-fields', node => node.hidden), true);
    assert.equal(await panel.$eval('#destination', select => select.getClientRects().length > 0), true);
    assert.equal(await panel.$eval('#destination', select => select.value), 'new');
    assert.equal(await panel.$eval('#agent-label', node => node.textContent), 'Template agent');
    assert.equal(await panel.$eval('#restore', button => button.hidden), true);
    await panel.select('#destination', 'existing');
    assert.equal(await panel.$eval('#agent-label', node => node.textContent), 'Existing agent');
    assert.equal(await panel.$eval('#restore', button => button.hidden), false);
    assert.equal(await panel.$eval('#preview', button => button.disabled), true);

    await tab.bringToFront();
    await run.press('record');
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording · '), storedStep);
    await tab.click('#ready');
    await run.press('stop');
    await panel.waitForSelector('#steps li:nth-child(2)', storedStep);
    await panel.waitForSelector('#preview:enabled', storedStep);
    await tab.evaluate(() => { document.title = 'untouched'; });
    const before = (await browser.pages()).length;
    await run.press('preview');
    await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), storedStep);
    const pages = await browser.pages();
    assert.equal(pages.length, before + 1);
    assert.equal(await pages.at(-1).evaluate(() => document.title), 'clicked');
    assert.equal(await tab.evaluate(() => document.title), 'untouched');
    assert.equal(await panel.$eval('#preview', button => button.textContent), 'Preview');
    assert.equal(await panel.$eval('#save-fields', node => node.hidden), false);
  });

const dropdownPage = () => `<title>Dropdown</title>
  <select id="dropdown" onchange="document.title = 'changed ' + this.value">
    <option value="" disabled selected>Please select an option</option>
    <option value="1">Option 1</option>
    <option value="2">Option 2</option>
  </select>`;

test('a recorded dropdown choice replays as keyboard steps and fires change', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Unused' }], dropdownPage);
  if (!run) return;
  const { browser, panel, tab } = run;
  await tab.bringToFront();
  await run.press('record');
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording · '), storedStep);
  // Real keyboard input: the recorder ignores synthetic events. ArrowDown skips the disabled placeholder.
  await tab.focus('#dropdown');
  await tab.keyboard.press('ArrowDown');
  await tab.waitForFunction(() => document.title === 'changed 1', { polling: 100 });
  await tab.keyboard.press('ArrowDown');
  await tab.waitForFunction(() => document.title === 'changed 2', { polling: 100 });
  await run.press('stop');
  await panel.waitForSelector('#preview:enabled', storedStep);
  assert.deepEqual(await panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording.steps
    .filter(step => step.type === 'change').map(step => [step.value, step.option])), [
    ['Option 1', { index: 1, count: 3, enabledBefore: 0 }], ['Option 2', { index: 2, count: 3, enabledBefore: 1 }]]);
  // Keyboard dropdown steps are verified in MIA's browser: a note in the report, no warning.
  assert.equal(await panel.$eval('#dropdown-warning', node => node.hidden), true);
  assert.match(await panel.$eval('#report', node => node.textContent), /saved as keyboard steps \(click, Home, ↓ ×1, Enter\)\./);
  await run.press('preview');
  await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), storedStep);
  const replayed = (await browser.pages()).at(-1);
  assert.notEqual(replayed, tab);
  assert.deepEqual(await replayed.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['2', 'changed 2']);
});

const pausePage = async () => `<!doctype html><title>Pause</title>
  <script>window.clicks = [];</script>
  <button id="a" onclick="clicks.push(Date.now())">A</button>
  <button id="b" onclick="clicks.push(Date.now())">B</button>`;

// A stopped three-step recording (open, click, click) for Preview, with the pause field set as a person would.
async function pausedPreview(t, seconds) {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], pausePage);
  if (!run) return;
  const { panel, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => chrome.storage.session.set({ recording: { id: 'paused-preview', active: false, steps: [
    { type: 'navigate', url: base + '/' },
    { type: 'click', selectors: [['button#a']], offsetX: 1, offsetY: 1 },
    { type: 'click', selectors: [['button#b']], offsetX: 1, offsetY: 1 }] } }), base);
  await panel.waitForSelector('#preview:enabled', storedStep);
  await panel.evaluate(seconds => {
    const field = document.getElementById('preview-pause');
    field.value = String(seconds);
    field.dispatchEvent(new Event('change'));
  }, seconds);
  await panel.waitForFunction(async seconds => (await chrome.storage.local.get('previewPause')).previewPause === seconds,
    storedStep, seconds);
  return run;
}

test('Preview waits the chosen pause between steps, none after the last, and locks the field while running', { timeout: 45_000 }, async t => {
  const run = await pausedPreview(t, 2);
  if (!run) return;
  const { browser, panel, tab } = run;
  const started = Date.now();
  await run.press('preview');
  await panel.waitForSelector('#preview-pause:disabled', storedStep);
  await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), { polling: 50, timeout: 15_000 });
  const finished = Date.now();
  const replayed = (await browser.pages()).at(-1);
  assert.notEqual(replayed, tab);
  const clicks = await replayed.evaluate(() => window.clicks);
  assert.equal(clicks.length, 2);
  // Two pauses of 2 s sit between the three steps.
  assert.ok(clicks[0] - started >= 2_000, `First click after ${clicks[0] - started} ms.`);
  assert.ok(clicks[1] - clicks[0] >= 2_000, `Clicks ${clicks[1] - clicks[0]} ms apart.`);
  assert.ok(finished - started >= 4_000);
  assert.ok(finished - clicks[1] < 1_500, `Finished ${finished - clicks[1]} ms after the last step.`);
  assert.equal(await panel.$eval('#preview-pause', field => field.disabled), false);
});

test('Stop during a Preview pause stops at once after the panel reopens', { timeout: 45_000 }, async t => {
  const run = await pausedPreview(t, 10);
  if (!run) return;
  const { browser, panel, base } = run;
  const before = await browser.pages();
  await run.press('preview');
  // The open step has loaded the page, so the run now sits in its 10 s pause.
  await panel.waitForFunction(async () => (await chrome.storage.session.get('runner')).runner?.status === 'running', storedStep);
  let replayed;
  const deadline = Date.now() + 10_000;
  while (!replayed && Date.now() < deadline) {
    for (const page of await browser.pages()) if (!before.includes(page) && page.url().startsWith(base)
      && await page.evaluate(() => document.readyState === 'complete' && Array.isArray(window.clicks)).catch(() => false)) replayed = page;
    if (!replayed) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(replayed, 'Preview opened the page.');
  const pausedAt = Date.now();
  await panel.reload();
  await panel.waitForSelector('#record-controls', { ...storedStep, visible: true });
  assert.equal(await panel.$eval('#preview', button => button.textContent), 'Stop preview');
  assert.equal(await panel.$eval('#preview', button => button.disabled), false);
  const stopped = Date.now();
  await run.press('preview');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('runner')).runner?.status === 'stopped', { polling: 20, timeout: 5_000 });
  assert.ok(Date.now() - stopped < 500, `Stopped after ${Date.now() - stopped} ms.`);
  // Wait past the point where the pause would have ended: a runner that clicked late would fail here.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, pausedAt + 10_500 - Date.now())));
  assert.deepEqual(await replayed.evaluate(() => window.clicks), []);
});

test('Wait options add one wait or one after every step, without doubling up or passing 50 steps', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], pausePage);
  if (!run) return;
  const { panel, base, press } = run;
  await press('show-record');
  const seed = async (id, clicks) => {
    await panel.evaluate(({ base, id, clicks }) => chrome.storage.session.set({ recording: { id, active: false, steps: [
      { type: 'navigate', url: base + '/' },
      ...Array.from({ length: clicks }, (_, index) => ({ type: 'click', selectors: [[`button#b${index}`]], offsetX: 1, offsetY: 1 }))
    ] } }), { base, id, clicks });
    await panel.waitForFunction(count => document.querySelectorAll('#steps > li').length === count, storedStep, clicks + 1);
  };
  const titles = () => panel.$$eval('#steps > li', rows => rows.map(row => row.querySelector(':scope > strong').textContent));
  const add = async (where, seconds = 3) => {
    await panel.$eval('#wait-where', (select, where) => { select.value = where; }, where);
    await panel.$eval('#wait-seconds', (input, seconds) => { input.value = String(seconds); }, seconds);
    await panel.$eval('#add-wait', button => button.click());
    return panel.$eval('#wait-status', status => [status.getAttribute('role'), status.textContent]);
  };
  await seed('waits', 3);
  assert.deepEqual(await panel.$$eval('#wait-where option', options => options.map(option => option.textContent)), ['One step', 'After every step']);
  assert.deepEqual(await panel.$eval('#wait-seconds', input => [input.value, input.min, input.max, input.step, input.labels[0].textContent.trim()]),
    ['3', '1', '10', '1', 'Seconds']);
  // After every step: one wait in each gap, none after the last step.
  assert.deepEqual(await add('every', 2), ['status', 'Added 3 Wait steps.']);
  assert.deepEqual(await titles(), ['Open page', 'Wait', 'Click', 'Wait', 'Click', 'Wait', 'Click']);
  assert.deepEqual(await panel.$$eval('#steps > li', rows => rows.filter(row => row.querySelector(':scope > strong').textContent === 'Wait')
    .map(row => row.querySelector('label > input').value)), ['2', '2', '2']);
  // Running it again adds nothing.
  assert.deepEqual(await add('every'), ['status', 'No Wait steps added: every gap already has one.']);
  assert.equal((await titles()).length, 7);
  // One step appends a single wait with the chosen seconds and focuses it; a gap next to a wait is skipped.
  assert.deepEqual(await add('one', 5), ['status', 'Added 1 Wait step.']);
  assert.deepEqual(await panel.$eval('#steps > li:last-child', row => [row.querySelector(':scope > strong').textContent,
    row.querySelector('label > input').value, document.activeElement === row.querySelector('label > input')]), ['Wait', '5', true]);
  assert.deepEqual(await add('every'), ['status', 'No Wait steps added: every gap already has one.']);
  // A gap between two existing waits gets no third one, and an existing gap is still filled.
  await seed('mixed', 3);
  assert.deepEqual(await add('one'), ['status', 'Added 1 Wait step.']);
  assert.equal(await dragStep(panel, 4, 1, false), 'drop-before');
  assert.deepEqual(await titles(), ['Open page', 'Wait', 'Click', 'Click', 'Click']);
  assert.deepEqual(await add('every'), ['status', 'Added 2 Wait steps.']);
  assert.deepEqual(await titles(), ['Open page', 'Wait', 'Click', 'Wait', 'Click', 'Wait', 'Click']);
  // Dropping a tile on itself, in either half, keeps the order.
  for (const after of [false, true]) {
    assert.equal(await dragStep(panel, 2, 2, after), after ? 'drop-after' : 'drop-before');
    assert.deepEqual(await titles(), ['Open page', 'Wait', 'Click', 'Wait', 'Click', 'Wait', 'Click']);
  }
  // An invalid unused Seconds value is refused by Add Wait but does not block the save form.
  assert.deepEqual(await add('one', 1.5), ['status', 'Seconds must be a whole number from 1 to 10.']);
  assert.deepEqual(await panel.evaluate(() => {
    const seconds = document.querySelector('#wait-seconds');
    return [seconds.validity.valid, seconds.form?.id, document.querySelector('#wait-where').form?.id,
      [...document.querySelector('#playbook').elements].some(field => field.id.startsWith('wait-'))];
  }), [false, 'wait-form', 'wait-form', false]);
  assert.equal((await titles()).length, 7);
  // Enter in Seconds submits the wait form implicitly; the panel cancels that, so it never reloads and loses edits.
  assert.equal(await panel.evaluate(() => new Promise(resolve => {
    window.addEventListener('submit', event => {
      resolve(event.defaultPrevented);
      event.preventDefault();
    }, { once: true });
    document.querySelector('#wait-seconds').value = '3';
    document.querySelector('#wait-form').requestSubmit();
  })), true);
  assert.equal((await titles()).length, 7);
  // Over the 50-step limit nothing is added and the message says why.
  await seed('limit', 25);
  assert.deepEqual(await add('every'), ['status', 'Adding waits would make 51 steps; the limit is 50.']);
  assert.equal(await panel.$eval('#wait-status', status => status.dataset.state), 'error');
  assert.equal((await titles()).length, 26);
});

test('position-only clicks warn in a banner and on each affected step', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], pausePage);
  if (!run) return;
  const { panel, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => chrome.storage.session.set({ recording: { id: 'position-clicks', active: false, steps: [
    { type: 'navigate', url: base + '/' },
    { type: 'click', selectors: [['body > button:nth-of-type(1)']], offsetX: 1, offsetY: 1 },
    { type: 'click', selectors: [['button#b']], offsetX: 1, offsetY: 1 },
    { type: 'click', selectors: [['body > button:nth-of-type(2)']], offsetX: 1, offsetY: 1 }] } }), base);
  await panel.waitForSelector('#preview:enabled', storedStep);
  const position = "Warning: this click is saved only by its position on the page, so MIA's browser may not find it. Test it with Preview, or re-record it.";
  assert.equal(await panel.$eval('#position-warning', node => !node.hidden && node.textContent),
    "2 clicks are saved only by their position on the page, so MIA's browser may not find them. Test them with Preview, or re-record them.");
  const notes = () => panel.$$eval('#steps > li', rows => rows.map(row => row.querySelector('p.warning')?.textContent ?? ''));
  assert.deepEqual(await notes(), ['', position, '', position]);
  // Editing the target updates the note and banner at once, without a redraw.
  const editTarget = value => panel.evaluate(value => {
    const input = [...document.querySelectorAll('#steps > li')[3].querySelectorAll('input')].find(field => field.value.includes('button'));
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }, value);
  await editTarget('button.play-alt');
  assert.deepEqual(await notes(), ['', position, '', '']);
  assert.equal(await panel.$eval('#position-warning', node => !node.hidden && node.textContent), position);
  await editTarget('body > button:nth-of-type(2)');
  assert.deepEqual(await notes(), ['', position, '', position]);
  assert.match(await panel.$eval('#position-warning', node => node.textContent), /^2 clicks/);
  // The note sits above the step's buttons.
  assert.equal(await panel.evaluate(() => document.querySelectorAll('#steps > li')[3].lastElementChild.className), 'actions');
  // One position-only click gets the single-click text.
  await panel.evaluate(base => chrome.storage.session.set({ recording: { id: 'one-position-click', active: false, steps: [
    { type: 'navigate', url: base + '/' },
    { type: 'click', selectors: [['body > button:nth-of-type(1)']], offsetX: 1, offsetY: 1 }] } }), base);
  await panel.waitForFunction(text => document.getElementById('position-warning').textContent === text, storedStep, position);
  await panel.evaluate(base => chrome.storage.session.set({ recording: { id: 'no-position-click', active: false, steps: [
    { type: 'navigate', url: base + '/' }, { type: 'click', selectors: [['button#b']], offsetX: 1, offsetY: 1 }] } }), base);
  await panel.waitForFunction(() => document.getElementById('position-warning').hidden, storedStep);
});

test('at 320 px the step-1 agent dropdown stays inside its step and ellipsizes a long label', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#go' }], () => '<button id="go">Go</button>', {
    otherAgents: [{ AgentConfigID: 'old-setup-agent', AgentName: 'Old setup agent with a long descriptive name', UpdatedAt: 'old-0',
      Model: { system_prompt: 'Old.\n\n[browser-playbook-recorder:my-browser]\nrun\n[/browser-playbook-recorder:my-browser]' },
      Agent: { playbooks: [] } }] });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  await panel.setViewport({ width: 320, height: 800 });
  await panel.select('#run-agent', 'old-setup-agent');
  await panel.waitForSelector('#setup-run-agent', { visible: true });
  const layout = await panel.evaluate(() => {
    const select = document.getElementById('run-agent');
    const content = select.closest('.step-content');
    const box = content.getBoundingClientRect();
    const style = getComputedStyle(content);
    return { fits: document.documentElement.scrollWidth === innerWidth, padding: style.paddingLeft,
      inside: select.getBoundingClientRect().right <= box.right - parseFloat(style.paddingRight) + 0.5,
      ellipsis: getComputedStyle(select).textOverflow, label: select.selectedOptions[0].textContent };
  });
  assert.deepEqual(layout, { fits: true, padding: '8px', inside: true, ellipsis: 'ellipsis',
    label: 'Old setup agent with a long descriptive name (old-setu…)' });
});

// Every visible element stays inside the panel, and text blocks do not spill out of their own box.
const overflowing = panel => panel.evaluate(() => {
  const describe = el => el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.className ? '.' + [...el.classList].join('.') : '');
  const bad = [];
  if (document.documentElement.scrollWidth > innerWidth) bad.push(`page scrolls to ${document.documentElement.scrollWidth}px`);
  for (const el of document.querySelectorAll('body *')) {
    if (!el.checkVisibility() || ['OPTION', 'SCRIPT'].includes(el.tagName)) continue;
    const box = el.getBoundingClientRect();
    if (!box.width) continue;
    const clips = ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || getComputedStyle(el).overflowX !== 'visible';
    if (box.right > innerWidth + 0.5 || box.left < -0.5) bad.push(`${describe(el)} spans ${Math.round(box.left)}-${Math.round(box.right)}px`);
    else if (!clips && el.clientWidth && el.scrollWidth > el.clientWidth + 1) bad.push(`${describe(el)} text is ${el.scrollWidth}px in ${el.clientWidth}px`);
  }
  return bad;
});

test('long targets, URLs and names stay inside the panel at 320 and 400 px', { timeout: 90_000 }, async t => {
  const longUrl = '/' + 'launch-video-'.repeat(15) + 'end';
  const videoSelector = 'button[aria-label="Play the launch video: Introducing Dreamteam"]';
  const unbroken = 'div.aVeryLongClassNameWithoutBreaksThatKeepsGoingAndGoingForeverAndEver > button:nth-of-type(3)';
  const longName = 'Dreamteam launch demo agent with a very long descriptive name that keeps going';
  const videoPage = async () => '<!doctype html><title>Launch</title><button aria-label="Play the launch video: Introducing Dreamteam"><svg width="16" height="16"></svg></button>';
  const run = await setupRunner(t, [{ type: 'open', url: longUrl }, { type: 'click', selector: videoSelector }], videoPage, {
    otherAgents: [{ AgentConfigID: 'long-agent-with-a-long-identifier', AgentName: longName, UpdatedAt: 'long-0',
      Model: { system_prompt: 'Long.' }, Agent: { playbooks: [{ name: 'dreamteam-launch-video-playbook-for-the-big-meeting',
        description: '', steps: [{ type: 'open', url: 'https://example.test' + longUrl }] }] } },
    { AgentConfigID: 'old-long-agent-with-a-long-identifier', AgentName: longName + ' setup', UpdatedAt: 'old-long-0',
      Model: { system_prompt: 'Long.\n\n[browser-playbook-recorder:my-browser]\nrun\n[/browser-playbook-recorder:my-browser]' },
      Agent: { playbooks: [] } }] });
  if (!run) return;
  const { panel, base, press } = run;
  await panel.bringToFront();
  // Status lines that quote a target, as a failed step or save would.
  const quote = ids => panel.evaluate((ids, unbroken, url) => {
    for (const id of ids) Object.assign(document.getElementById(id), { hidden: false,
      textContent: `Step 3 failed: Could not find ${unbroken} on ${url}.` }).dataset.state = 'error';
  }, ids, unbroken, base + longUrl);
  const check = async (name, width) => assert.deepEqual(await overflowing(panel), [], `${name} at ${width}px`);
  // The user's case: a real recorded click on an icon-only video button.
  const { tab } = run;
  await tab.bringToFront();
  await run.press('record');
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording · '), storedStep);
  await tab.click('button[aria-label^="Play the launch"]');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording?.steps
    ?.some(step => step.type === 'click'), storedStep);
  await run.press('stop');
  await panel.waitForSelector('#preview:enabled', storedStep);
  await panel.bringToFront();
  await press('show-record');
  assert.ok((await panel.$$eval('#steps input', inputs => inputs.map(input => input.value)))
    .some(value => value.includes('Introducing Dreamteam')));
  for (const width of [320, 400]) {
    await panel.setViewport({ width, height: 900 });
    await check('recorded', width);
  }
  for (const width of [320, 400]) {
    await panel.setViewport({ width, height: 900 });
    // Run tab: long agent label, playbook name and Starts at URL; then the confirm dialog quoting the agent.
    await press('show-run');
    await panel.select('#run-agent', 'long-agent-with-a-long-identifier');
    await panel.select('#run-playbook', '0');
    await press('start-edit');
    await quote(['start-url-status', 'meet-target']);
    await check('run', width);
    await press('start-edit');
    await panel.select('#run-agent', 'old-long-agent-with-a-long-identifier');
    await panel.waitForSelector('#setup-run-agent:enabled', storedStep);
    await press('setup-run-agent');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await check('confirm', width);
    await panel.$eval('#confirm button[value="cancel"]', button => button.click());
    await panel.waitForFunction(() => !document.querySelector('#confirm').open, storedStep);
    // Run step 4: every launch status, after a long agent label, wraps inside its step with its dot.
    const stateOf = key => ({ admitted: 'success', failed: 'error', rejected: 'error', unknown: 'error', ended: 'neutral' })[key] ?? 'waiting';
    const launchTexts = [...Object.entries(launchStatus).map(([key, text]) => [text, stateOf(key)]),
      ['Sending request…', 'waiting'], ['Refreshing status…', 'waiting'],
      ['Send could not be confirmed. Select the original agent to retry.', 'error']];
    assert.ok(launchTexts.some(([text]) => text === 'Request sent. Checking whether Mia has joined…'));
    // The panel re-renders step 4 on its own; an observer puts the shown status back before each frame.
    await panel.evaluate(() => {
      const content = document.getElementById('meet-launch-line').closest('.step-content');
      const agent = document.getElementById('meet-launch-agent');
      const status = document.getElementById('meet-launch-status');
      globalThis.showLaunch = shown => {
        globalThis.launchShown = shown;
        if (content.hidden) content.hidden = false;
        if (agent.textContent !== shown.label) agent.textContent = shown.label;
        if (status.textContent !== shown.text) status.textContent = shown.text;
        if (status.dataset.state !== shown.state) status.dataset.state = shown.state;
      };
      globalThis.keepLaunch = new MutationObserver(() => globalThis.showLaunch(globalThis.launchShown));
      globalThis.keepLaunch.observe(content, { attributes: true, childList: true, characterData: true, subtree: true });
    });
    for (const [text, state] of launchTexts) {
      await panel.evaluate(shown => globalThis.showLaunch(shown), { label: longName + ' (long-age…): ', text, state });
      await check('launch: ' + text, width);
    }
    await panel.evaluate(() => globalThis.keepLaunch.disconnect());
    // Record tab: step cards, position note, banners and the converter report with long targets.
    await press('show-record');
    await panel.evaluate(({ base, longUrl, videoSelector, unbroken }) => chrome.storage.session.set({ recording: {
      id: 'long-' + innerWidth, active: false, steps: [
        { type: 'navigate', url: base + longUrl },
        { type: 'click', selectors: [[videoSelector]], offsetX: 1, offsetY: 1 },
        { type: 'click', selectors: [[unbroken]], offsetX: 1, offsetY: 1 },
        { type: 'change', selectors: [['select#' + 'aVeryLongDropdownIdWithoutBreaks'.repeat(3)]], value: 'Option 1' }] } }),
      { base, longUrl, videoSelector, unbroken });
    await panel.waitForSelector('#preview:enabled', storedStep);
    assert.equal(await panel.$eval('#position-warning', node => node.hidden), false);
    await check('record', width);
    // Preview, save and conversion errors quoting a long target.
    await quote(['preview-status', 'save-status', 'conversion-error']);
    await check('record-errors', width);
  }
});

test('an invalid stored Preview pause shows as 0', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], pausePage);
  if (!run) return;
  const { panel } = run;

  // A typed value is clamped to whole seconds from 0 to 10.
  for (const [typed, shown] of [['25', 10], ['1.5', 2], ['-3', 0], ['7', 7]]) {
    await panel.evaluate(typed => {
      const field = document.getElementById('preview-pause');
      field.value = typed;
      field.dispatchEvent(new Event('change'));
    }, typed);
    await panel.waitForFunction(async shown => (await chrome.storage.local.get('previewPause')).previewPause === shown, storedStep, shown);
    assert.equal(await panel.$eval('#preview-pause', field => field.value), String(shown));
  }
  // A valid value is read back, so the 0s below come from validation, not the field's default.
  for (const [stored, shown] of [[4, '4'], ['3', '0'], [4, '4'], [2.5, '0'], [4, '4'], [11, '0'], [4, '4'], [-1, '0']]) {
    await panel.evaluate(stored => chrome.storage.local.set({ previewPause: stored }), stored);
    await panel.reload();
    // Agents load after the panel has read the pause.
    await panel.waitForSelector('#run-agent option[value="fixture-agent"]', storedStep);
    await panel.waitForFunction(shown => document.getElementById('preview-pause').value === shown, storedStep, shown);
  }
});

test('each dropdown that falls back under the step limit shows the note on its step, and the banner counts them', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], dropdownPage);
  if (!run) return;
  const { panel, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => {
    const choose = (id, value, arrows) =>
      ({ type: 'change', selectors: [[`select#${id}`]], value, option: { index: arrows, count: 40, enabledBefore: arrows } });
    const clicks = Array.from({ length: 20 }, (_, i) => ({ type: 'click', selectors: [[`button#b${i}`]], offsetX: 1, offsetY: 1 }));
    return chrome.storage.session.set({ recording: { id: 'two-fallbacks', active: false,
      steps: [{ type: 'navigate', url: base + '/' }, choose('day', '31', 30), choose('month', 'November', 28), ...clicks] } });
  }, base);
  await panel.waitForSelector('#preview:enabled', storedStep);
  const notes = await panel.$$eval('#steps > li', rows => rows.map(row => row.querySelector('p.warning')?.textContent ?? ''));
  assert.equal(notes.length, 23);
  const note = "Saved as a type step to stay within 50 steps. MIA's browser cannot choose this dropdown option, but Preview can still choose it in this browser when no other option has the same label.";
  assert.deepEqual(notes.slice(0, 3), ['', note, note]);
  assert.ok(notes.slice(3).every(text => text === ''));
  assert.equal(await panel.$eval('#dropdown-warning', node => !node.hidden && node.textContent),
    "2 dropdowns were saved as type steps to stay within 50 steps. MIA's browser cannot choose those options, but Preview can still choose them in this browser when no other option has the same label.");
});

test('dropdown type and keyboard steps pick their options, and a missing option stops with a clear error', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'type', selector: '#dropdown', text: 'Option 1' },
    { type: 'click', selector: '#dropdown' }, { type: 'key', keys: 'Home' }, { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'Enter' },
    { type: 'type', selector: '#dropdown', text: 'Nope' }
  ], dropdownPage);
  if (!run) return;
  await run.start();
  await run.status('Could not find the option "Nope" in that dropdown.', 30_000);
  assert.deepEqual(await run.tab.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['2', 'changed 2']);
});

test('a Wait step between dropdown keys only pauses and still fires change once', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#dropdown' }, { type: 'key', keys: 'Home' }, { type: 'wait', seconds: 1 },
    { type: 'key', keys: 'ArrowDown' }, { type: 'key', keys: 'Enter' }
  ], () => dropdownPage().replace('onchange="', 'onchange="window.changes = (window.changes ?? 0) + 1; '));
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.deepEqual(await run.tab.evaluate(() => [document.getElementById('dropdown').value, document.title, window.changes]),
    ['2', 'changed 2', 1]);
});

test('dropdown keys the page cancels do not change the choice', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#dropdown' }, { type: 'key', keys: 'Home' }, { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'ArrowDown' }, { type: 'key', keys: 'Enter' }
  ], () => dropdownPage().replace('<select id="dropdown"', '<select id="dropdown" onkeydown="event.preventDefault()"'));
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.deepEqual(await run.tab.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['', 'Dropdown']);
});

const meetingUrl = 'https://meet.google.com/abc-defg-hij';
const meetingWarning = 'Switch to the tab you want to share, not the meeting tab.';

async function waitPanelText(panel, selector, expected) {
  try {
    await panel.waitForFunction((selector, value) => document.querySelector(selector).textContent === value,
      storedStep, selector, expected);
  } catch {
    assert.equal(await panel.$eval(selector, node => node.textContent), expected, selector);
  }
}

test('the Orange highlight is on by default and its Options switch turns the focus ring off live', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const outline = async () => {
    await panel.bringToFront();
    await panel.keyboard.press('Tab');
    return panel.evaluate(() => {
      if (document.activeElement === document.body) return false;
      const style = getComputedStyle(document.activeElement);
      return `${style.outlineStyle} ${style.outlineColor}`;
    });
  };
  await panel.waitForFunction(() => document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  const orange = 'solid rgb(249, 115, 22)';
  assert.equal(await outline(), orange);
  assert.equal(await panel.$('#highlight-enabled'), null);
  const options = await browser.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  assert.equal(await options.$('#focus-outline'), null);
  for (const width of [320, 400]) {
    await options.setViewport({ width, height: 800 });
    const layout = await options.$eval('#orange-highlight', element => {
      const row = element.closest('.switch-row').getBoundingClientRect();
      const label = document.getElementById('orange-highlight-label').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return { role: element.getAttribute('role'), checked: element.getAttribute('aria-checked'),
        name: element.getAttribute('aria-labelledby'), right: Math.abs(row.right - box.right) < 1,
        besideLabel: box.left >= label.right, height: box.height, width: box.width };
    });
    assert.deepEqual(layout, { role: 'switch', checked: 'true', name: 'orange-highlight-label', right: true,
      besideLabel: true, height: 44, width: 52 }, `layout at ${width}px`);
  }
  await options.bringToFront();
  await options.focus('#orange-highlight');
  await options.keyboard.press('Space');
  await options.waitForFunction(() => document.getElementById('orange-highlight').getAttribute('aria-checked') === 'false');
  await panel.waitForFunction(() => !document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  // With the orange ring off, keyboard focus falls back to a neutral ring.
  const neutral = await outline();
  assert.match(neutral, /^solid rgb/);
  assert.notEqual(neutral, orange);
  await options.bringToFront();
  await options.keyboard.press('Enter');
  await panel.waitForFunction(() => document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  assert.equal(await options.$eval('#orange-highlight', element => element.getAttribute('aria-checked')), 'true');
});

test('the dark-only theme meets contrast targets and fits a 320px viewport', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const pages = [
    { file: 'panel.html', field: '#run-agent', colors: {
      primary: '#record', body: '#recording-status', muted: 'label', link: '#options',
      error: '#conversion-error', warning: '#private-warning', success: '#save-status',
      selectedTab: '#show-record', inactiveTab: '#show-run'
    } },
    { file: 'options.html', field: '#key', colors: {
      primary: '#settings [type=submit]', body: '#stored', muted: 'label', success: '#status'
    } }
  ];
  for (const { file, field, colors } of pages) {
    const page = await browser.newPage();
    await page.setViewport({ width: 320, height: 800 });
    await page.goto(`chrome-extension://${extensionId}/${file}`);
    const scheme = 'dark';
    await page.emulateMediaFeatures([
      { name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }
    ]);
    if (file === 'panel.html') await page.click('#show-record');
    const result = await page.evaluate(async ({ colors, field }) => {
      const faces = await document.fonts.load('400 13.5px Geist');
      await document.fonts.ready;
      const pixel = document.createElement('canvas');
      pixel.width = pixel.height = 1;
      const context = pixel.getContext('2d', { willReadFrequently: true });
      function rgba(color) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      }
      function blend([red, green, blue, alpha], base) {
        return [red, green, blue].map((channel, index) => (channel * alpha + base[index] * (255 - alpha)) / 255);
      }
      function background(element) {
        if (!element) return [255, 255, 255];
        const color = rgba(getComputedStyle(element).backgroundColor);
        return color[3] === 255 ? color.slice(0, 3) : blend(color, background(element.parentElement));
      }
      function contrast(first, second) {
        const luminance = rgb => rgb.map(channel => channel / 255).map(value =>
          value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        ).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
        return (high + 0.05) / (low + 0.05);
      }
      for (const selector of ['#conversion-error', '#private-warning', colors.success]) {
        const element = document.querySelector(selector);
        if (!element) continue;
        element.hidden = false;
        if (!element.textContent) element.textContent = 'Fixture status';
      }
      document.querySelector(colors.success).dataset.state = 'success';
      const saveFields = document.querySelector('#save-fields');
      if (saveFields) saveFields.hidden = false;
      const ratios = Object.fromEntries(Object.entries(colors).map(([role, selector]) => {
        const element = document.querySelector(selector);
        const base = background(element);
        return [role, contrast(blend(rgba(getComputedStyle(element).color), base), base)];
      }));
      const input = document.querySelector(field);
      const border = blend(rgba(getComputedStyle(input).borderTopColor), background(input));
      const typography = Object.fromEntries([
        ['body', document.body], ['label', document.querySelector(colors.muted)],
        ['button', document.querySelector(colors.primary)], ['input', document.querySelector('input.input')]
      ].map(([role, element]) => {
        const { fontFamily, fontSize } = getComputedStyle(element);
        return [role, { family: fontFamily.split(',')[0].trim().replaceAll('"', ''), size: fontSize }];
      }));
      const links = [...document.querySelectorAll('#redraft')].map(link => {
        const { left, height } = link.getBoundingClientRect();
        const { borderLeftWidth, paddingLeft } = getComputedStyle(link);
        return { id: link.id, height, textLeft: left + parseFloat(borderLeftWidth) + parseFloat(paddingLeft) };
      });
      return {
        ratios, fieldRatio: contrast(border, background(input.closest('.card'))),
        typography, links, fieldLeft: (document.querySelector('#name') ??
          document.querySelector('input.input')).getBoundingClientRect().left,
        width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth, fontLoaded: faces.some(face => face.status === 'loaded'),
        reducedMotion: getComputedStyle(document.querySelector(colors.primary)).transitionDuration === '0s'
      };
    }, { colors, field });
    for (const [role, ratio] of Object.entries(result.ratios)) {
      assert.ok(ratio >= 4.5, `${file} ${scheme} ${role} contrast was ${ratio.toFixed(2)}:1`);
    }
    assert.ok(result.fieldRatio >= 3, `${file} ${scheme} field border contrast was ${result.fieldRatio.toFixed(2)}:1`);
    assert.equal(result.width, 320);
    assert.ok(Math.max(result.scrollWidth, result.bodyWidth) <= result.width, `${file} ${scheme} overflowed`);
    assert.equal(result.fontLoaded, true, `${file} ${scheme} did not load the bundled Geist face`);
    for (const [role, actual] of Object.entries(result.typography)) {
      assert.deepEqual(actual, { family: 'Geist', size: role === 'label' ? '12.5px' : '13.5px' },
        `${file} ${scheme} ${role} typography`);
    }
    for (const { id, height, textLeft } of result.links) {
      assert.equal(textLeft, result.fieldLeft, `${file} ${scheme} #${id} should align with the fields`);
      assert.ok(height >= 40, `${file} ${scheme} #${id} must be at least 40px high`);
    }
    assert.equal(result.reducedMotion, true);
    t.diagnostic(`${file} ${scheme} minimum text contrast ${Math.min(...Object.values(result.ratios)).toFixed(2)}:1, field border ${result.fieldRatio.toFixed(2)}:1, no horizontal overflow`);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    const lightPreference = await page.evaluate(() => {
      const dialog = document.querySelector('dialog');
      dialog?.showModal();
      return {
        prefersLight: matchMedia('(prefers-color-scheme: light)').matches,
        background: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(document.body).color,
        card: getComputedStyle(document.querySelector('main .card')).backgroundColor,
        dialog: dialog ? getComputedStyle(dialog).backgroundColor : null
      };
    });
    assert.deepEqual(lightPreference, {
      prefersLight: true,
      background: 'rgb(19, 17, 16)',
      text: 'rgb(244, 242, 240)',
      card: 'rgb(25, 22, 21)',
      dialog: file === 'panel.html' ? 'rgb(25, 22, 21)' : null
    }, `${file} should stay dark with a light system preference`);
    await page.close();
  }
});

test('shows the Run prerequisites and distinguishes missing key, empty agents, and empty playbooks',
  { timeout: 45_000 }, async t => {
    const extension = await launchExtension(t);
    if (!extension) return;
    const { browser, extensionId } = extension;
    const panel = await browser.newPage();
    await panel.evaluateOnNewDocument(() => {
      window.agentFixtures = [];
      globalThis.fetch = async () => Response.json({ agent_configs: window.agentFixtures });
    });
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    await waitPanelText(panel, '#agents-status', 'Add your MeetStream API key in Options.');
    assert.equal(await panel.$eval('#agents-status button', button => button.textContent), 'Options');
    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
    await waitPanelText(panel, '#agents-status', 'No agents found. Check your API key in Options.');
    assert.equal(await panel.$eval('#agents-status button', button => button.textContent), 'Options');
    await panel.evaluate(async () => {
      window.agentFixtures = [{ AgentConfigID: 'fixture', AgentName: 'Fixture', Agent: { playbooks: [] } }];
      await chrome.storage.local.set({ apiKey: 'updated-fixture-key' });
    });
    await panel.waitForSelector('#run-agent option[value="fixture"]');
    await panel.select('#run-agent', 'fixture');
    await panel.waitForSelector('#playbooks-empty', { visible: true });
    await waitPanelText(panel, '#playbooks-empty', 'This agent has no saved playbooks yet.');
    assert.equal(await panel.$eval('#run-playbook', select => select.disabled), true);
    assert.equal(await panel.$eval('#start-site', site => site.hidden), true);
  });

test('Refresh agents loads once, retains the Run selection, and recovers after failure', { timeout: 45_000 }, async t => {
  const extension = await launchExtension(t);
  if (!extension) return;
  const { browser, extensionId } = extension;
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument(() => {
    window.agentRequests = 0;
    globalThis.fetch = () => new Promise((resolve, reject) => {
      window.agentRequests++;
      window.finishAgents = (names, label) => names
        ? resolve(Response.json({ agent_configs: [{
          AgentConfigID: 'fixture', AgentName: label, Agent: { playbooks: names.map(name => ({ name })) }
        }] }))
        : reject(new Error('Fixture request failed'));
    });
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await waitPanelText(panel, '#agents-status', 'Add your MeetStream API key in Options.');
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
  const requests = count => panel.waitForFunction(count => window.agentRequests === count, storedStep, count);
  const finish = (names, label) => panel.evaluate((names, label) => window.finishAgents(names, label), names, label);
  const ready = () => panel.waitForFunction(() => !document.getElementById('run-refresh').disabled, storedStep);
  const selected = () => panel.$eval('#run-playbook', list => list.selectedOptions[0].textContent);
  await requests(1);
  await finish(['first', 'keep'], 'Original');
  await ready();
  await panel.select('#run-agent', 'fixture');
  await panel.select('#run-playbook', '1');

  await panel.$eval('#run-refresh', button => { button.click(); button.click(); });
  await requests(2);
  assert.equal(await panel.$eval('#run-refresh', button => button.disabled), true);
  await waitPanelText(panel, '#agents-status', 'Loading agents…');
  await finish(['keep', 'new'], 'Updated');
  await ready();
  assert.equal(await panel.$eval('#run-agent', list => list.selectedOptions[0].textContent), 'Updated (fixture)');
  assert.equal(await selected(), 'keep');
  assert.equal(await panel.$eval('#run-playbook', list => list.options[2].textContent), 'new');

  // Refresh agents sits in the Agent step, which is collapsed once an agent is chosen.
  await panel.click('.meet-step:first-child .step-head .step-change');
  await panel.click('#run-refresh');
  await requests(3);
  await finish(null);
  await panel.waitForFunction(() => document.getElementById('agents-status').textContent !== 'Loading agents…', storedStep);
  assert.ok(await panel.$eval('#agents-status', status => status.textContent.length));
  assert.equal(await selected(), 'keep');
  await ready();
  await panel.click('#run-refresh');
  await requests(4);
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'new-fixture-key' }));
  await finish(['stale'], 'Stale');
  await requests(5);
  assert.equal(await panel.$eval('#run-refresh', button => button.disabled), true);
  assert.equal(await selected(), 'keep');
  await finish(['new'], 'Recovered');
  await ready();
  assert.equal(await selected(), 'Choose a playbook');
  await waitPanelText(panel, '#agents-status', '');
});

test('can restore an agent backup without a recording', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>', { allowSetup: true });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  await panel.click('#show-record');
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), true);
  assert.equal(await panel.$eval('#agent', select => select.getClientRects().length > 0), true);
  await panel.select('#destination', 'existing');
  await panel.select('#agent', 'fixture-agent');
  assert.deepEqual(await panel.$eval('#restore', button => ({
    visible: button.getClientRects().length > 0, enabled: !button.disabled
  })), { visible: true, enabled: false }, 'no backup yet');
  await panel.evaluate(() => chrome.storage.local.set({
    'agent-backup:fixture-agent:2026-12-12T00:00:00.000Z:fixture': {
      AgentConfigID: 'fixture-agent', Agent: { playbooks: [] },
      Model: { provider: 'fixture', system_prompt: 'Backed-up prompt.' }
    }
  }));
  await panel.waitForFunction(() => !document.querySelector('#restore').disabled, { polling: 100, timeout: 5_000 });

  // A cancelled restore keeps the last result and the password follow-up.
  await panel.evaluate(() => {
    const status = document.querySelector('#save-status');
    status.textContent = 'Playbook saved and verified.';
    status.dataset.state = 'success';
    document.querySelector('#login-followup').hidden = false;
    const password = document.querySelector('#password-status');
    password.textContent = 'Password saved to the agent.';
    password.hidden = false;
  });
  await run.press('restore');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.bringToFront();
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    !document.querySelector('#restore').disabled, { polling: 100, timeout: 5_000 });
  assert.deepEqual(await panel.evaluate(() => ({
    status: document.querySelector('#save-status').textContent,
    state: document.querySelector('#save-status').dataset.state,
    followup: document.querySelector('#login-followup').hidden ? '' : document.querySelector('#password-status').textContent
  })), { status: 'Playbook saved and verified.', state: 'success', followup: 'Password saved to the agent.' });

  await run.press('restore');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await waitPanelText(panel, '#confirm-title', 'Restore last backup?');
  await panel.bringToFront();
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#save-status', 'Agent restored from the last backup.');
  assert.equal(await panel.$eval('#save-status', status => status.getClientRects().length > 0), true);
  assert.equal(await panel.$eval('#login-followup', list => list.hidden), true);
});

async function interceptMeetingFixture(tab, body = '<h1>Meeting fixture</h1>') {
  await tab.setRequestInterception(true);
  tab.on('request', request => {
    if (new URL(request.url()).hostname === 'meet.google.com') {
      return request.respond({ status: 200, contentType: 'text/html', body });
    }
    return request.continue();
  });
}

async function openMeetingFixture(tab, url = meetingUrl) {
  await interceptMeetingFixture(tab);
  await tab.goto(url);
}

test('refuses to start a playbook in a Google Meet tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/elsewhere' }], () => '<p>Local fixture</p>');
  if (!run) return;
  await openMeetingFixture(run.tab);
  assert.deepEqual(await run.message('runner.start'), { error: meetingWarning });
  assert.equal(run.tab.url(), meetingUrl);
  assert.equal(await run.tab.$eval('h1', node => node.textContent), 'Meeting fixture');
});

test('refuses to continue a paused playbook in a Google Meet tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'open', url: '/elsewhere' }
  ], () => '<input type="password">');
  if (!run) return;
  await run.start();
  await run.status('Sign in on the page, then choose Continue');
  await interceptMeetingFixture(run.tab);
  await Promise.all([run.tab.waitForNavigation(), run.tab.evaluate(url => {
    const link = document.createElement('a');
    link.href = url;
    link.click();
  }, meetingUrl)]);
  assert.deepEqual(await run.message('runner.continue'), { error: meetingWarning });
  assert.equal(run.tab.url(), meetingUrl);
  assert.equal(await run.tab.$eval('h1', node => node.textContent), 'Meeting fixture');
});

const clickCount = (run, selector = '#ready') => run.tab.$eval(selector, button => Number(button.dataset.clicks ?? 0));
const settleMeet = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms));

async function launchWorker(run, callback, ...args) {
  const url = new URL('background.js', run.panel.url()).href;
  const target = await run.browser.waitForTarget(candidate => candidate.type() === 'service_worker' && candidate.url() === url);
  const session = await target.createCDPSession();
  try {
    const expression = `(${callback})(${args.map(value => JSON.stringify(value)).join(',')})`;
    const result = await session.send('Runtime.evaluate', { expression, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined);
    return result.result.value;
  } finally {
    await session.detach();
  }
}

async function mockBotRequests(run, creates, statuses = []) {
  await launchWorker(run, (creates, statuses) => {
    globalThis.botCalls = [];
    globalThis.fetch = async (url, options) => {
      botCalls.push({ url, method: options.method, redirect: options.redirect, credentials: options.credentials,
        auth: options.headers.Authorization === 'Token fixture-key', idempotency: options.headers['Idempotency-Key'],
        body: options.body && JSON.parse(options.body) });
      const create = url === 'https://api.meetstream.ai/api/v1/bots/create_bot' && options.method === 'POST';
      const status = url === 'https://api.meetstream.ai/api/v1/bots/fixture-bot/status' && options.method === 'GET';
      if (!create && !status) throw new Error('Unexpected mock request.');
      const next = (create ? creates : statuses).shift();
      if (next === 'hold') {
        await new Promise(resolve => { globalThis.releaseBotRequest = resolve; });
        throw new Error('Hidden transport error');
      }
      return Response.json(next.body, { status: next.code });
    };
  }, creates, statuses);
}

const botCalls = run => launchWorker(run, () => globalThis.botCalls);
const mockCreated = { code: 201, body: { bot_id: 'fixture-bot', status: 'Active' } };
const sentMessage = 'Request sent. Checking whether Mia has joined…';
const submitMeet = async panel => {
  await panel.bringToFront();
  await panel.click('#confirm-action');
};
const changeMeetLink = (panel, value) => panel.$eval('#meet-link', (input, value) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}, value);

test('Record and Run tabs isolate controls, preserve state, and keep the open Meet path working',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }], () =>
      '<button id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>');
    if (!run) return;
    const { panel, tab } = run;
    await panel.evaluate(() => {
      const fetchFixture = globalThis.fetch;
      globalThis.modeWrites = [];
      globalThis.fetch = (url, options) => {
        if (options?.method !== 'GET') globalThis.modeWrites.push(options?.method);
        return fetchFixture(url, options);
      };
    });
    const statuses = ['Joining', 'In Waiting Room', 'InMeeting', 'MediaProcessing'];
    await mockBotRequests(run, [mockCreated, { code: 400, body: { error: 'fixture-key private provider error' } }],
      [{ code: 503, body: { error: 'private status error' } },
        ...statuses.map(status => ({ code: 200, body: { bot_id: 'fixture-bot', status } }))]);
    await panel.bringToFront();
    await panel.setViewport({ width: 320, height: 800 });
    const ax = await panel.createCDPSession();
    const visiblePanels = async () => {
      const { nodes } = await ax.send('Accessibility.getFullAXTree');
      return nodes.filter(node => !node.ignored && node.role?.value === 'tabpanel').map(node => node.name.value);
    };
    const focused = () => panel.evaluate(() => document.activeElement.id);
    const fits = () => panel.evaluate(() => document.documentElement.scrollWidth === innerWidth);
    const toggles = () => panel.$$eval('#playbook-mode [role="tab"]', tabs => tabs.map(tab =>
      [tab.textContent, tab.getAttribute('aria-selected'), tab.tabIndex]));
    assert.deepEqual(await toggles(), [['Run a playbook', 'true', 0], ['Record a playbook', 'false', -1]]);
    assert.deepEqual(await visiblePanels(), ['Run a playbook']);
    assert.equal(await fits(), true);
    await panel.focus('#show-run');
    await panel.keyboard.press('Tab');
    // The chosen agent's step is done, so Tab reaches its Change link first.
    assert.equal(await panel.evaluate(() => document.activeElement.matches('.meet-step:first-child .step-head .step-change')), true);
    await panel.focus('#show-run');
    await panel.keyboard.press('End');
    assert.equal(await focused(), 'show-record');
    assert.deepEqual(await toggles(), [['Run a playbook', 'false', -1], ['Record a playbook', 'true', 0]]);
    assert.deepEqual(await visiblePanels(), ['Record a playbook']);
    assert.equal(await fits(), true);
    await panel.keyboard.press('Tab');
    assert.equal(await focused(), 'record');
    await waitPanelText(panel, '#record', 'Record');
    await waitPanelText(panel, '#show-run', 'Run a playbook');
    assert.deepEqual(await botCalls(run), []);
    assert.equal(await panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording), undefined);
    await tab.bringToFront();
    await run.press('record');
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording · '), storedStep);
    const reopened = await run.browser.newPage();
    await reopened.goto(panel.url());
    await reopened.waitForSelector('#record-controls #stop:enabled', { ...storedStep, visible: true });
    assert.equal(await reopened.$eval('#show-record', node => node.getAttribute('aria-selected')), 'true');
    assert.equal(await reopened.$eval('#run-controls', node => node.hidden), true);
    await reopened.close();
    await tab.click('#ready');
    await run.press('stop');
    await panel.waitForSelector('#steps li:nth-child(2)', storedStep);
    await panel.bringToFront();
    await panel.type('#name', 'keep-draft');
    await panel.type('#description', ' Keep this draft.');
    const draft = await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel => document.querySelector(sel).value));
    await panel.click('#show-run');
    assert.equal(await focused(), 'show-run');
    await tab.bringToFront();
    await run.start();
    await run.status('Finished');
    assert.equal(await clickCount(run), 2);

    const meeting = await run.browser.newPage();
    await openMeetingFixture(meeting);
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);
    await panel.select('#meet-source', 'link');
    await changeMeetLink(panel, meetingUrl + '?authuser=2');
    await panel.bringToFront();
    await panel.click('#show-record');
    assert.deepEqual(await visiblePanels(), ['Record a playbook']);
    assert.equal(await panel.$eval('#meet-send', button => button.getClientRects().length), 0);
    assert.deepEqual(await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel =>
      document.querySelector(sel).value)), draft);
    await panel.keyboard.press('ArrowLeft');
    assert.equal(await focused(), 'show-run');
    assert.deepEqual(await visiblePanels(), ['Run a playbook']);
    assert.deepEqual(await panel.evaluate(() => ['#run-agent', '#run-playbook', '#meet-source', '#meet-link'].map(sel =>
      document.querySelector(sel).value)), ['fixture-agent', '0', 'link', meetingUrl + '?authuser=2']);
    assert.equal(await fits(), true);
    assert.deepEqual(await botCalls(run), []);
    assert.deepEqual(await panel.evaluate(() => globalThis.modeWrites), []);
    assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false);
    await panel.select('#meet-source', 'open');
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await waitPanelText(panel, '#confirm-count', meetingUrl);
    assert.match(await panel.$eval('#confirm-agent', node => node.textContent), /Fixture/);
    await panel.bringToFront();
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    assert.deepEqual(await botCalls(run), []);

    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await meeting.goto('https://meet.google.com/xyz-abcd-efg');
    await waitPanelText(panel, '#meet-target', 'Google Meet: https://meet.google.com/xyz-abcd-efg');
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-error', 'The meeting changed. Review the new link before sending.');
    assert.deepEqual(await botCalls(run), []);
    await meeting.goto(meetingUrl);
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);

    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    const [created] = await botCalls(run);
    assert.deepEqual({ ...created, idempotency: undefined }, {
      url: 'https://api.meetstream.ai/api/v1/bots/create_bot', method: 'POST', redirect: 'error', credentials: 'omit', auth: true,
      idempotency: undefined,
      body: { meeting_link: meetingUrl, agent_config_id: 'fixture-agent', audio_required: false, video_required: false }
    });
    assert.match(created.idempotency, /^[0-9a-f-]{36}$/);
    assert.equal((await botCalls(run)).length, 1);
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    await run.press('meet-refresh');
    await waitPanelText(panel, '#meet-launch-error', 'Could not confirm Mia’s current status. Try again.');
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    for (const text of ['Joining', 'Waiting for admission', 'In meeting', 'Mia has left the meeting.']) {
      await panel.waitForSelector('#meet-refresh:enabled', storedStep);
      await run.press('meet-refresh');
      await waitPanelText(panel, '#meet-launch-status', text);
    }
    assert.deepEqual((await botCalls(run)).slice(1).map(call => [call.method, call.url, call.redirect, call.auth]),
      Array(5).fill(['GET', 'https://api.meetstream.ai/api/v1/bots/fixture-bot/status', 'error', true]));
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', 'MeetStream rejected the send request.');
    const calls = await botCalls(run);
    assert.equal(calls.length, 7);
    assert.notEqual(calls[6].idempotency, created.idempotency);
    assert.doesNotMatch(await panel.$eval('body', body => body.innerText), /fixture-key|private provider error|private status error/);
    assert.deepEqual(await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel =>
      document.querySelector(sel).value)), draft);
    await ax.detach();
    assert.equal(tab.url(), run.base + '/');
  });

test('pasted Meet source is explicit, prevents concurrent create, and retries an uncertain send with the same key',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<title>Demo fixture</title>');
    if (!run) return;
    const { browser, panel } = run;
    const room = 'https://meet.google.com/qwe-rtyu-iop';
    await mockBotRequests(run, ['hold', { ...mockCreated, code: 507 }],
      [{ code: 200, body: { status: 'NotAllowed', error: 'private provider error' } }]);
    const first = await browser.newPage();
    await openMeetingFixture(first);
    const second = await browser.newPage();
    await interceptMeetingFixture(second);
    await second.goto('https://meet.google.com/xyz-abcd-efg');
    await waitPanelText(panel, '#meet-target', 'Multiple meetings are open. Paste the link for the meeting you want.');
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    await panel.select('#meet-source', 'link');
    await changeMeetLink(panel, 'https://meet.google.com/landing');
    await waitPanelText(panel, '#meet-target', 'Enter a Google Meet link with a meeting code.');
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    await changeMeetLink(panel, 'https://zoom.us/j/87150426398');
    await waitPanelText(panel, '#meet-target', "MIA's browser joins Google Meet only.");
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    // Typing a link keeps step 2 open and focused until focus leaves it.
    const typed = 'https://meet.google.com/xyz-abcd-efg?authuser=1';
    await changeMeetLink(panel, '');
    await panel.bringToFront();
    await panel.focus('#meet-link');
    await panel.keyboard.type(typed);
    const meetingStep = '.meet-step[aria-labelledby="meet-step-meeting"]';
    assert.deepEqual(await panel.evaluate(step => ({
      value: document.querySelector('#meet-link').value, focus: document.activeElement.id,
      state: document.querySelector(step).dataset.state, open: !document.querySelector(`${step} .step-content`).hidden
    }), meetingStep), { value: typed, focus: 'meet-link', state: 'done', open: true });
    await panel.keyboard.press('Tab');
    await panel.waitForFunction(step => document.querySelector(`${step} .step-content`).hidden, { polling: 100, timeout: 5_000 }, meetingStep);
    const pasted = room.toUpperCase() + '/?authuser=2#fragment';
    await changeMeetLink(panel, pasted);
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + room);

    const otherPanel = await browser.newPage();
    await otherPanel.evaluateOnNewDocument(() => {
      globalThis.fetch = async url => {
        if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected panel request.');
        return Response.json({ agent_configs: [{ AgentConfigID: 'fixture-agent', AgentName: 'Fixture', Agent: {} }] });
      };
    });
    await otherPanel.goto(panel.url());
    await otherPanel.waitForSelector('#run-agent option[value="fixture-agent"]', storedStep);
    await otherPanel.select('#run-agent', 'fixture-agent');
    await otherPanel.select('#meet-source', 'link');
    await changeMeetLink(otherPanel, pasted);
    await otherPanel.waitForSelector('#meet-send:enabled', storedStep);
    await otherPanel.$eval('#meet-send', button => button.click());
    await otherPanel.waitForSelector('#confirm[open]', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await waitPanelText(panel, '#confirm-count', room);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', 'Sending request…');
    await otherPanel.waitForFunction(async () => Boolean((await chrome.storage.local.get('miaMeetLaunch:qwe-rtyu-iop'))['miaMeetLaunch:qwe-rtyu-iop']), storedStep);
    await submitMeet(otherPanel);
    await waitPanelText(otherPanel, '#meet-launch-error', 'A request for this meeting is already in progress.');
    await launchWorker(run, () => { globalThis.releaseBotRequest(); });
    await waitPanelText(panel, '#meet-launch-status', 'Send could not be confirmed. You can retry the same request.');
    assert.equal((await botCalls(run)).length, 1);

    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'other-fake-key' }));
    const retry = async () => {
      await panel.waitForSelector('#meet-send:enabled', storedStep);
      await waitPanelText(panel, '#meet-send', 'Retry sending Mia');
      await run.press('meet-send');
      await panel.waitForSelector('#confirm[open]', storedStep);
      await submitMeet(panel);
    };
    await retry();
    await waitPanelText(panel, '#meet-launch-error', 'Restore the original MeetStream key in Options before retrying.');
    assert.equal((await botCalls(run)).length, 1);
    const entry = await panel.evaluate(async () => (await chrome.storage.local.get('miaMeetLaunch:qwe-rtyu-iop'))['miaMeetLaunch:qwe-rtyu-iop']);
    assert.doesNotMatch(JSON.stringify(entry), /fixture-key|other-fake-key/);
    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
    await retry();
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    const [initial, replay] = await botCalls(run);
    assert.deepEqual(replay, initial);
    assert.equal(initial.body.meeting_link, room);
    assert.equal(first.url(), meetingUrl);
    assert.equal(second.url(), 'https://meet.google.com/xyz-abcd-efg');
    assert.equal(run.tab.url(), run.base + '/');
    await run.press('meet-refresh');
    await waitPanelText(panel, '#meet-launch-status', 'MeetStream reported that Mia could not join or stay in the meeting.');
    assert.doesNotMatch(await panel.$eval('body', body => body.innerText), /private provider error|Hidden transport error/);
  });

const savedAgent = panel => panel.evaluate(async () =>
  (await (await fetch('https://api.meetstream.ai/api/v1/mia', { method: 'GET' })).json()).agent_configs[0]);

test('saving a playbook to an agent removes old pacing and recovery lines and says so', { timeout: 45_000 }, async t => {
  const rest = 'Keep this prompt.\r\n  Keep  this  spacing.\r\nTrailing note.';
  const pacing = '[browser-playbook-recorder:pacing]\nPause about 3 seconds after each step.\n[/browser-playbook-recorder:pacing]';
  const recovery = '[browser-playbook-recorder:recovery]\nLook for the closest visible match.\n[/browser-playbook-recorder:recovery]';
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], () => '<p>Fixture</p>', {
    allowSetup: true, systemPrompt: [rest, pacing, recovery].join('\n\n')
  });
  if (!run) return;
  const { panel, base, press } = run;
  await panel.bringToFront();
  assert.deepEqual(await panel.evaluate(() => ['mia-pacing-line', 'mia-pacing', 'mia-recovery-line', 'mia-recovery']
    .map(id => document.getElementById(id))), [null, null, null, null]);
  await press('start-edit');
  await panel.$eval('#start-url', (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, base + '/changed');
  await panel.waitForSelector('#start-save:enabled', storedStep);
  await press('start-save');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.bringToFront();
  assert.match(await panel.$eval('#confirm-count', node => node.textContent),
    /Also removes the old pacing\/recovery lines from the system prompt\./);
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  assert.equal((await savedAgent(panel)).Model.system_prompt, rest);
});

test('Start website edits only the first step of an agent playbook, after confirmation', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/start' }, { type: 'click', selector: '#go' }],
    () => '<title>Start fixture</title><button id="go">Go</button>', { allowSetup: true,
      otherPlaybooks: [{ name: 'other', description: 'Other fixture', steps: [{ type: 'click', selector: '#other' }] }] });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  const before = await savedAgent(panel);
  const playbookStep = '.meet-step[aria-labelledby="meet-step-playbook"]';
  assert.equal(await panel.$eval(`${playbookStep} .step-summary`, node => node.textContent),
    'local-runner · ' + new URL(run.base).host);
  assert.equal(await panel.$eval('#start-summary', node => node.textContent), `Starts at ${run.base}/start`);
  assert.equal(await panel.$eval('#start-site', node => node.checkVisibility()), false);
  await run.press('start-edit');
  assert.equal(await panel.$eval('#start-site', node => node.checkVisibility()), true);
  // Step 2 shows one "Done" (the step's own); the open editor's toggle says Close.
  assert.equal(await panel.$eval('#start-edit', node => node.textContent), 'Close');
  assert.equal(await panel.evaluate(() => document.activeElement.id), 'start-url');
  assert.equal(await panel.$eval('#start-url', input => input.value), run.base + '/start');
  assert.equal(await panel.$eval('#start-save', button => button.disabled), true);
  const type = value => panel.$eval('#start-url', (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }, value);
  for (const value of ['ftp://example.test/', 'https://user:secret@example.test/', 'not a url']) {
    await type(value);
    assert.equal(await panel.$eval('#start-save', button => button.disabled), true, value);
    assert.match(await panel.$eval('#start-url-status', node => node.textContent), /http:\/\/ or https:\/\//);
  }
  await type('https://example.test/new-start');
  assert.equal(await panel.$eval('#start-url-status', node => node.textContent), '');
  await run.press('start-save');
  await waitPanelText(panel, '#confirm-title', 'Replace playbook on this agent?');
  await panel.$eval('#confirm button[value="cancel"]', button => button.click());
  await panel.waitForFunction(() => !document.querySelector('#confirm[open]'));
  assert.equal(await panel.evaluate(() => globalThis.fixturePuts ?? 0), 0);
  await panel.waitForSelector('#start-save:enabled');
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  const after = await savedAgent(panel);
  const [beforeRunner, beforeOther] = before.Agent.playbooks;
  const [afterRunner, afterOther] = after.Agent.playbooks;
  assert.deepEqual(afterRunner, { ...beforeRunner, steps: [{ type: 'open', url: 'https://example.test/new-start' }, beforeRunner.steps[1]] });
  assert.deepEqual(afterOther, beforeOther);
  assert.equal(await panel.$eval('#run-playbook', select => select.value), '0');
  assert.equal(await panel.$eval('#start-url', input => input.value), 'https://example.test/new-start');

  // A playbook without a leading open step gets one inserted as step 1.
  await panel.select('#run-playbook', '1');
  assert.equal(await panel.$eval('#start-url', input => input.value), '');
  await type('https://example.test/other-start');
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  assert.deepEqual((await savedAgent(panel)).Agent.playbooks[1].steps,
    [{ type: 'open', url: 'https://example.test/other-start' }, { type: 'click', selector: '#other' }]);
});

test('Start website saves a playbook with old delay keys without them', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/start' }], () => '<title>Start fixture</title>', { allowSetup: true,
    otherPlaybooks: [{ name: 'other', description: 'Other fixture', step_delay_ms: 3000,
      steps: [{ type: 'open', url: 'https://example.test/old', delay_ms: 500 }, { type: 'click', selector: '#other', wait_ms: 200 }] }] });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  await panel.select('#run-playbook', '1');
  await run.press('start-edit');
  await panel.$eval('#start-url', input => {
    input.value = 'https://example.test/new-start';
    input.dispatchEvent(new Event('input'));
  });
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  const saved = (await savedAgent(panel)).Agent.playbooks;
  assert.doesNotMatch(JSON.stringify(saved), /delay_ms|wait_ms/);
  assert.deepEqual(saved[1], { name: 'other', description: 'Other fixture',
    steps: [{ type: 'open', url: 'https://example.test/new-start' }, { type: 'click', selector: '#other' }] });
});

test('the Run tab is one five-step flow that starts at Agent', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }], () => '<button id="ready">Ready</button>');
  if (!run) return;
  const { panel } = run;
  const states = () => panel.$$eval('.meet-step', steps => steps.map(step => step.dataset.state));
  const summaries = () => panel.$$eval('.meet-step .step-summary', nodes => nodes.map(node => node.textContent));
  await panel.select('#run-agent', '');
  assert.equal(await panel.$('#run-from-meet'), null);
  assert.deepEqual(await panel.$$eval('.meet-step h3', nodes => nodes.map(node => node.textContent)),
    ['Agent', 'Playbook', 'Meeting', 'Bring Mia in', 'Ask Mia']);
  assert.deepEqual(await states(), ['current', 'locked', 'locked', 'locked', 'locked']);
  assert.deepEqual(await summaries(), ['', 'After an agent is ready', 'After a playbook is chosen',
    'After the meeting is picked', 'After Mia is in the meeting']);
  assert.equal(await panel.$eval('#run-agent', node => node.checkVisibility()), true);
  assert.deepEqual(await panel.evaluate(() => ['mia-pacing-line', 'mia-pacing', 'mia-recovery-line', 'mia-recovery']
    .map(id => document.getElementById(id))), [null, null, null, null]);

  await panel.select('#run-agent', 'fixture-agent');
  assert.deepEqual(await states(), ['done', 'current', 'locked', 'locked', 'locked']);
  assert.match((await summaries())[0], /^Fixture \(/);
  assert.equal(await panel.$eval('#run-playbook', node => node.checkVisibility()), true);

  await panel.select('#run-playbook', '0');
  assert.deepEqual(await states(), ['done', 'done', 'current', 'locked', 'locked']);
  assert.equal((await summaries())[1], 'local-runner');
  assert.equal(await panel.$eval('#meet-source', node => node.checkVisibility()), true);
});

test('Meet flow opens one step at a time and checks admission automatically', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }],
    () => '<title>Demo fixture</title><button id="ready">Ready</button>', { allowSetup: true, systemPrompt:
      'Keep this prompt.\n\n[browser-playbook-recorder:my-browser]\nrun <name>\n[/browser-playbook-recorder:my-browser]\n\n' +
      '[browser-playbook-recorder:pacing]\nPause.\n[/browser-playbook-recorder:pacing]\n\n' +
      '[browser-playbook-recorder:recovery]\nRecover.\n[/browser-playbook-recorder:recovery]' });
  if (!run) return;
  const { panel } = run;
  const meet = await run.browser.newPage();
  await openMeetingFixture(meet);
  await run.tab.bringToFront();
  await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);
  const states = () => panel.$$eval('.meet-step', steps => steps.map(step => step.dataset.state));
  const open = () => panel.$$eval('.meet-step', steps => steps.map(step => !step.querySelector('.step-content').hidden));
  const summary = index => panel.$$eval('.meet-step .step-summary', nodes => nodes.map(node => node.textContent)).then(list => list[index]);
  const change = index => panel.$$eval('.meet-step', (steps, index) => steps[index].querySelector('.step-change').click(), index);
  assert.deepEqual(await states(), ['current', 'locked', 'locked', 'locked', 'locked']);
  assert.deepEqual(await open(), [true, false, false, false, false]);
  assert.equal(await summary(4), 'After Mia is in the meeting');
  // The old-block agent is set up inside step 1.
  assert.equal(await panel.$eval('#setup-run-agent', node => node.checkVisibility()), true);

  // A cancelled setup is not an error; the dialog says the old prompt lines go too.
  await run.press('setup-run-agent');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.bringToFront();
  assert.equal(await panel.$eval('#confirm-count', node => node.textContent),
    'Remove the old My Browser playbook instructions from the system prompt and keep chat input enabled. ' +
    'Also removes the old pacing/recovery lines from the system prompt.');
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    !document.querySelector('#setup-run-agent').disabled, { polling: 100, timeout: 5_000 });
  assert.equal(await panel.$eval('#setup-run-status', node => node.textContent), '');
  assert.deepEqual(await states(), ['current', 'locked', 'locked', 'locked', 'locked']);

  await run.press('setup-run-agent');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.bringToFront();
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#setup-run-status', "Agent set up for MIA's browser.");
  assert.equal((await savedAgent(panel)).Model.system_prompt, 'Keep this prompt.');
  assert.deepEqual(await states(), ['done', 'done', 'done', 'current', 'locked']);
  assert.match(await summary(0), /^Fixture \(/);
  assert.equal(await summary(1), 'local-runner');
  assert.equal(await summary(2), meetingUrl.replace('https://', '') + ' (open tab)');
  assert.equal(await panel.$eval('#setup-run-status', node => node.checkVisibility()), true);
  assert.deepEqual(await open(), [false, false, false, true, false]);

  // A real click focuses the button; step 4 still collapses and focus moves on to Ask Mia.
  await panel.bringToFront();
  await panel.click('#meet-here');
  assert.deepEqual(await states(), ['done', 'done', 'done', 'done', 'current']);
  assert.deepEqual(await open(), [false, false, false, false, true]);
  assert.equal(await panel.evaluate(() => document.activeElement.id), 'meet-step-ask');
  assert.equal(await summary(3), 'Mia is already in the meeting');
  await waitPanelText(panel, '#meet-ask', 'Ask Mia to run the local-runner playbook.');
  assert.equal(await panel.$eval('#meet-ask', node => node.hidden), false);

  await mockBotRequests(run, [mockCreated], [{ code: 200, body: { bot_id: 'fixture-bot', status: 'InMeeting' } }]);
  await change(3);
  assert.deepEqual(await open(), [false, false, false, true, true]);
  await run.press('meet-send');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await submitMeet(panel);
  await waitPanelText(panel, '#meet-launch-status', sentMessage);
  // No Refresh status click: the panel checks again on its own.
  await panel.waitForFunction(() => document.querySelector('#meet-launch-status').textContent === 'In meeting',
    { polling: 100, timeout: 10_000 });
  assert.equal((await botCalls(run)).length, 2);
  assert.equal(await summary(3), 'Mia is in the meeting');
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), true);
});

test('another agent’s admitted bot does not mark the selected agent ready in the meeting wizard', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>',
    { otherAgents: [{ AgentConfigID: 'other-agent', AgentName: 'Other fixture', Agent: { playbooks: [] } }] });
  if (!run) return;
  const { panel, press } = run;
  await panel.bringToFront();
  await panel.evaluate(link => chrome.storage.local.set({ ['miaMeetLaunch:' + new URL(link).pathname.slice(1)]: {
    status: 'admitted', botId: 'fixture-bot', agentId: 'fixture-agent', intent: 'fixture-intent' } }), meetingUrl);
  await mockBotRequests(run, [], [{ code: 200, body: { bot_id: 'fixture-bot', status: 'InMeeting' } }]);
  await panel.select('#meet-source', 'link');
  await changeMeetLink(panel, meetingUrl);
  const bring = '.meet-step[aria-labelledby="meet-step-send"]';
  await waitPanelText(panel, bring + ' .step-summary', 'Mia is in the meeting');
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), true);
  await panel.select('#run-agent', 'other-agent');
  await panel.waitForFunction(selector => document.querySelector(selector).dataset.state !== 'done', storedStep, bring);
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), false);
});

test('Meet status checks stop while hidden and unlock Bring Mia in when she is removed', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>');
  if (!run) return;
  const { panel, tab, press } = run;
  await panel.bringToFront();
  await panel.evaluate(link => {
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const presenceTimers = new Map();
    let nextTimer = -1;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 15_000) return schedule(callback, delay, ...args);
      const id = nextTimer--;
      presenceTimers.set(id, () => callback(...args));
      return id;
    };
    window.clearTimeout = id => {
      if (id < 0) presenceTimers.delete(id);
      else cancel(id);
    };
    window.presenceTimerCount = () => presenceTimers.size;
    window.firePresenceCheck = () => {
      const [next] = presenceTimers;
      if (!next) return false;
      const [id, check] = next;
      presenceTimers.delete(id);
      check();
      return true;
    };
    const key = 'miaMeetLaunch:' + new URL(link).pathname.slice(1);
    return chrome.storage.local.set({ [key]: {
      status: 'admitted', botId: 'fixture-bot', agentId: 'fixture-agent', intent: 'fixture-intent'
    } });
  }, meetingUrl);
  await mockBotRequests(run, [], ['InMeeting', 'Kicked'].map(status => ({
    code: 200, body: { bot_id: 'fixture-bot', status }
  })));
  const count = () => panel.evaluate(() => window.presenceTimerCount());
  const fire = () => panel.evaluate(() => window.firePresenceCheck());
  assert.equal(await count(), 0);
  assert.deepEqual(await botCalls(run), []);

  await panel.select('#meet-source', 'link');
  await changeMeetLink(panel, meetingUrl);
  await waitPanelText(panel, '#meet-launch-status', 'In meeting');
  const bring = '.meet-step[aria-labelledby="meet-step-send"]';
  await waitPanelText(panel, bring + ' .step-summary', 'Mia is in the meeting');
  assert.equal(await count(), 1);

  await press('show-record');
  assert.equal(await count(), 0);
  assert.equal(await fire(), false);
  assert.deepEqual(await botCalls(run), []);
  await press('show-run');
  assert.equal(await count(), 1);
  await tab.bringToFront();
  await panel.waitForFunction(() => document.hidden && window.presenceTimerCount() === 0, storedStep);
  assert.deepEqual(await botCalls(run), []);
  await panel.bringToFront();
  await panel.waitForFunction(() => !document.hidden && window.presenceTimerCount() === 1, storedStep);
  assert.equal((await botCalls(run)).length, 1);

  assert.equal(await fire(), true);
  await waitPanelText(panel, '#meet-launch-status', 'Mia has left the meeting.');
  await panel.waitForSelector('#meet-send:enabled', { ...storedStep, visible: true });
  assert.equal(await panel.$eval(bring, step => step.dataset.state), 'current');
  assert.equal(await count(), 0);
  await panel.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await fire(), false);
  assert.deepEqual((await botCalls(run)).map(call => call.method), ['GET', 'GET']);
  await press('meet-send');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert.deepEqual((await botCalls(run)).map(call => call.method), ['GET', 'GET']);
});

test('opens a page that takes more than five seconds to respond', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/slow' },
    { type: 'click', selector: '#ready' }
  ], async url => {
    if (url !== '/slow') return '<p>Starting page</p>';
    await new Promise(resolve => setTimeout(resolve, 5_500));
    return '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>';
  });
  if (!run) return;
  await run.start();
  await run.status('Finished', 10_000);
  assert.equal(await (await run.replayTab()).$eval('#ready', node => node.textContent), 'Clicked');
});

test('clicks each target once across a navigation that takes 5.5 seconds', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#next' },
    { type: 'click', selector: '#ready' }
  ], async url => {
    if (url !== '/slow') {
      return '<a id="next" href="/slow" onclick="sessionStorage.first = Number(sessionStorage.first || 0) + 1">Next</a>';
    }
    await new Promise(resolve => setTimeout(resolve, 5_500));
    return '<button id="ready" onclick="sessionStorage.second = Number(sessionStorage.second || 0) + 1">Ready</button>';
  });
  if (!run) return;
  await run.start();
  await run.status('Finished', 10_000);
  assert.equal(run.tab.url(), run.base + '/slow');
  assert.deepEqual(await run.tab.evaluate(() => [sessionStorage.first, sessionStorage.second]), ['1', '1']);
});

test('stops during a pending page load without delivering the next step', { timeout: 45_000 }, async t => {
  let requested;
  const requestStarted = new Promise(resolve => { requested = resolve; });
  let sendPage;
  const response = new Promise(resolve => { sendPage = resolve; });
  const html = '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>';
  t.after(() => sendPage(html));
  const run = await setupRunner(t, [
    { type: 'open', url: '/slow' },
    { type: 'click', selector: '#ready' }
  ], url => {
    if (url !== '/slow') return '<p>Starting page</p>';
    requested();
    return response;
  });
  if (!run) return;
  await run.start();
  await requestStarted;
  await run.stop();
  await run.status('Stopped', 1_500);
  sendPage(html);
  const replay = await run.replayTab();
  await replay.waitForSelector('#ready');
  assert.equal(await replay.$eval('#ready', node => node.textContent), 'Ready');
});

test('runs a playbook across two page loads in the active tab and leaves other tabs alone', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'type', target: 'Search terms', text: 'reports', submit: true },
    { type: 'wait_for', selector: 'output' },
    { type: 'click', text: 'Reports' },
    { type: 'key', keys: 'Control+Enter' },
    { type: 'scroll', direction: 'bottom' }
  ], url => {
    if (url === '/form') return '<form action="/result"><label>Search terms<input name="term"></label><button>Submit</button></form>';
    if (url === '/result?term=reports') return `
      <output>Found reports</output><button id="report">Reports</button><div style="height:2500px"></div>
      <script>
        report.addEventListener('focus', () => {
          const next = report.cloneNode(true);
          next.addEventListener('click', () => document.body.dataset.clicks = Number(document.body.dataset.clicks || 0) + 1);
          report.replaceWith(next);
        }, { once: true });
        document.addEventListener('keydown', event => {
          if (event.ctrlKey && event.key === 'Enter') document.body.dataset.shortcut = 'yes';
        });
      </script>`;
    return '<p>Starting page</p>';
  });
  if (!run) return;
  const { browser, tab, base, status } = run;
  const unrelated = await browser.newPage();
  await unrelated.goto(base + '/other');
  await tab.goto(base + '/form');
  await tab.bringToFront();
  await run.start();
  await status('Finished');
  assert.equal(tab.url(), base + '/result?term=reports');
  assert.equal(unrelated.url(), base + '/other');
  assert.deepEqual(await tab.evaluate(() => [document.body.dataset.clicks, document.body.dataset.shortcut, scrollY > 0]),
    ['1', 'yes', true]);
  // Preview keeps no list of lines for Mia to say.
  assert.equal(Object.hasOwn(await run.runner(), 'say'), false);
});

const signInPage = url => url.split('?')[0] === '/signed-in'
  ? '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>'
  : '<form action="/signed-in"><input type="password" required><button>Sign in</button></form>';

test('a click that scrolls before its page navigates still owns the navigation', { timeout: 45_000 }, async t => {
  const recording = await startLocalRecording(t, (request, response) => response.end(request.url === '/page-2'
    ? '<h1>Page 2</h1>'
    : `<a id="next" href="/page-2" onclick="event.preventDefault();
        setTimeout(() => { location.href = this.href; }, 1000)">next</a><div style="height: 3000px"></div>`));
  if (!recording) return;
  const { fixture, panel } = recording;
  // The page navigates a moment after the click; the user scrolls in between.
  await fixture.click('#next');
  await fixture.mouse.wheel({ deltaY: 900 });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/page-2'), storedStep);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { types: recording.steps.map(step => step.type),
      asserted: recording.steps.find(step => step.type === 'click')?.assertedEvents?.map(event => new URL(event.url).pathname),
      opens: convertForReview(recording).steps.filter(step => step.type === 'open').map(step => new URL(step.url).pathname) };
  });
  assert.deepEqual(result.types.slice(-3), ['click', 'scroll', 'navigate']);
  assert.deepEqual(result.asserted, ['/page-2']);
  assert.deepEqual(result.opens, ['/']);
});

test('a new login name with spaces is normalized in its preview and the Log in step', { timeout: 45_000 }, async t => {
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.method === 'POST') {
      request.resume();
      return response.writeHead(303, { Location: '/signed-in' }).end();
    }
    response.end(request.url === '/signed-in' ? '<h1>Signed in</h1>' : `<form method="post" action="/signed-in">
      <label>Username <input id="username" name="username" autocomplete="username"></label>
      <label>Password <input id="password" name="password" type="password" autocomplete="current-password"></label>
      <button>Sign in</button>
    </form>`);
  }, '/sign-in');
  if (!recording) return;
  const { fixture, panel } = recording;
  await fixture.focus('#username');
  await fixture.type('#username', 'login-fixture@example.test');
  await fixture.keyboard.press('Tab');
  await fixture.type('#password', crypto.randomUUID());
  await Promise.all([fixture.waitForNavigation(), fixture.click('button')]);
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/signed-in'), storedStep);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  await panelPress(panel, 'show-record');
  await panel.select('#login', '__new__');
  await panel.$eval('#new-login', name => {
    name.value = 'free password';
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitPanelText(panel, '#new-login-preview', 'Saved as: free-password');
  assert.equal(await panel.$eval('#new-login-preview', preview => preview.hidden), false);
  assert.deepEqual(await panel.$$eval('#steps strong', titles => titles.map(title => title.textContent)), ['Open page', 'Log in']);
  assert.equal(await panel.$eval('#steps li:last-child input', name => name.value), 'free-password');
});

test('pauses on a sign-in page and continues after the user signs in', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], signInPage);
  if (!run) return;
  const { panel, tab, press, status } = run;
  await run.start();
  await status('Sign in on the page, then choose Continue');
  assert.equal(await tab.$eval('input[type=password]', input => input.value), '');
  assert.equal((await run.runner()).status, 'paused');
  await tab.type('input[type=password]', 'fixture-only');
  await Promise.all([tab.waitForNavigation(), tab.click('button')]);
  await run.resume();
  await status('Finished');
  assert.equal(await tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('continues a Record preview or stops it after reopening during a sign-in pause', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], signInPage);
  if (!run) return;
  const { browser, panel, tab, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => chrome.storage.session.set({
    recording: {
      id: 'preview-sign-in', active: false, steps: [
        { type: 'navigate', url: base + '/' },
        { type: 'change', selectors: [['aria/Username']], value: 'offline@example.test' },
        { type: 'change', selectors: [['aria/Password']], value: '' },
        { type: 'click', selectors: [['aria/Sign in']] }
      ]
    }
  }), base);
  await panel.waitForSelector('#login option[value="__new__"]', storedStep);
  await panel.select('#login', '__new__');
  await panel.waitForSelector('#preview:enabled', storedStep);
  assert.deepEqual(await panel.$$eval('#steps strong', titles => titles.map(title => title.textContent)),
    ['Open page', 'Log in']);
  assert.equal(await panel.$eval('#preview-continue', button => button.hidden), true);
  const previous = await browser.pages();
  await tab.bringToFront();
  await press('preview');
  await waitPanelText(panel, '#preview-status', 'Sign in on the page, then choose Continue');
  await panel.waitForSelector('#preview-continue:enabled', { ...storedStep, visible: true });
  const preview = (await browser.pages()).find(page => !previous.includes(page));
  await preview.type('input[type=password]', 'fixture-only');
  await Promise.all([preview.waitForNavigation(), preview.click('button')]);
  await press('preview-continue');
  await waitPanelText(panel, '#preview-status', 'Finished');
  assert.equal(await panel.$eval('#preview-continue', button => button.hidden), true);

  await tab.bringToFront();
  await press('preview');
  await waitPanelText(panel, '#preview-status', 'Sign in on the page, then choose Continue');
  await panel.reload();
  await panel.waitForSelector('#record-controls', { ...storedStep, visible: true });
  assert.equal(await panel.$eval('#preview-status', status => status.textContent), 'Sign in on the page, then choose Continue');
  assert.equal(await panel.$eval('#preview', button => button.textContent), 'Stop preview');
  assert.equal(await panel.$eval('#preview', button => button.disabled), false);
  await press('preview');
  await waitPanelText(panel, '#preview-status', 'Stopped');
  assert.equal(await panel.$eval('#preview-continue', button => button.hidden), true);
});

test('stops paused playbook replay after address-bar navigation in the replay tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => url === '/elsewhere'
    ? '<button id="continue-here">Unrelated page</button>' : '<input type="password">');
  if (!run) return;
  await run.start();
  await run.status('Sign in on the page, then choose Continue');
  const session = await run.tab.createCDPSession();
  await session.send('Page.navigate', { url: run.base + '/elsewhere', transitionType: 'typed' });
  await run.tab.waitForSelector('#continue-here');
  await run.status('Stopped: the Preview tab navigated away during playbook replay.');
  assert.deepEqual(await run.message('runner.continue'), { error: 'No sign-in step is waiting.' });
});

test('same-document Back stops a running playbook', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  const timeOrigin = await run.tab.evaluate(() => {
    history.pushState({}, '', '?step=next');
    return performance.timeOrigin;
  });
  await run.start();
  await run.status('Step 1 of 1: Wait for #missing');
  await run.tab.goBack({ timeout: 5_000 });
  assert.equal(await run.tab.evaluate(() => performance.timeOrigin), timeOrigin);
  await run.status('Stopped: the Preview tab navigated away during playbook replay.');
});

test('Back while a click step is still looking for its target stops playbook replay', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.tab.evaluate(() => history.pushState({}, '', '?step=next'));
  await run.start();
  await run.status('Step 1 of 1: Click #missing');
  await settleMeet(500);
  await run.tab.goBack({ timeout: 5_000 });
  await run.status('Stopped: the Preview tab navigated away during playbook replay.');
});

test('Back during an undelivered click attempt stops playbook replay', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.tab.evaluate(() => history.pushState({}, '', '?step=next'));
  // Hold each page attempt so the Back lands while one is in flight, as it can by chance on a slow machine.
  await launchWorker(run, () => {
    const inject = chrome.scripting.executeScript.bind(chrome.scripting);
    globalThis.attemptInFlight = false;
    chrome.scripting.executeScript = async options => {
      if (options.func?.name !== 'actOnPage') return inject(options);
      globalThis.attemptInFlight = true;
      await new Promise(resolve => setTimeout(resolve, 400));
      try { return await inject(options); } finally { globalThis.attemptInFlight = false; }
    };
  });
  await run.start();
  await run.status('Step 1 of 1: Click #missing');
  for (let tries = 0; !await launchWorker(run, () => globalThis.attemptInFlight); tries++) {
    assert.ok(tries < 100, 'No click attempt started.');
    await settleMeet(20);
  }
  await run.tab.goBack({ timeout: 5_000 });
  await run.status('Stopped: the Preview tab navigated away during playbook replay.');
});

test('a replayed click whose page calls history.back() keeps the playbook running', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#forward' },
    { type: 'click', selector: '#back' },
    { type: 'click', selector: '#done' }
  ], url => url.startsWith('/second')
    ? '<button id="back" onclick="history.back()">Back</button>'
    : '<a id="forward" href="/second">Forward</a><button id="done" onclick="document.title = \'done\'">Done</button>');
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).pathname, '/');
  assert.equal(await run.tab.title(), 'done');
});

test('allows a replay click to navigate with pushState and continue', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#next' },
    { type: 'click', selector: '#ready' }
  ], () => `
    <button id="next" onclick="history.pushState({}, '', '?step=next'); document.querySelector('#ready').hidden = false">Next</button>
    <button hidden id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).search, '?step=next');
  assert.equal(await clickCount(run), 1);
});

test('waits for a late sign-in form and continues after the user signs in', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/sign-in' },
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => {
    if (url.split('?')[0] === '/signed-in') {
      return '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>';
    }
    if (url !== '/sign-in') return '<p>Starting page</p>';
    return `
      <p>Loading sign-in</p>
      <template id="sign-in">
        <form action="/signed-in"><input type="password" required><button>Sign in</button></form>
      </template>
      <script>
        setTimeout(() => document.body.append(document.querySelector('template').content.cloneNode(true)), 1000);
      </script>`;
  });
  if (!run) return;
  const { status } = run;
  await run.start();
  await status('Sign in on the page, then choose Continue');
  const tab = await run.replayTab();
  await tab.type('input[type=password]', 'fixture-only');
  await Promise.all([tab.waitForNavigation(), tab.click('button')]);
  await run.resume();
  await status('Finished');
  assert.equal(await tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('pauses for sign-in when a form takes six seconds to appear', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/sign-in' },
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => {
    if (url.split('?')[0] === '/signed-in') {
      return '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>';
    }
    if (url !== '/sign-in') return '<p>Starting page</p>';
    return `
      <template><form action="/signed-in"><input type="password" required><button>Sign in</button></form></template>
      <script>setTimeout(() => document.body.append(document.querySelector('template').content.cloneNode(true)), 6000);</script>`;
  });
  if (!run) return;
  await run.start();
  await run.status('Sign in on the page, then choose Continue', 8_000);
  const tab = await run.replayTab();
  await tab.waitForSelector('input[type=password]');
  await tab.type('input[type=password]', 'fixture-only');
  await Promise.all([tab.waitForNavigation(), tab.click('button')]);
  await run.resume();
  await run.status('Finished');
  assert.equal(await tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('clicks a checkbox addressed by its accessible name once', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Alerts' }], () => `
    <input type="checkbox" aria-label="  ALERTS  " onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.deepEqual(await run.tab.$eval('input', field => [field.checked, field.dataset.clicks]), [true, '1']);
});

test('waits for a disabled checkbox by accessible name and clicks it once enabled', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'wait_for', text: 'Alerts', timeout_ms: 1_000 },
    { type: 'click', text: 'Alerts' }
  ], () => `
    <input type="checkbox" disabled aria-label="  ALERTS  " onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">`);
  if (!run) return;
  await run.start();
  await run.status('Step 2 of 2: Click Alerts');
  assert.equal(await run.tab.$eval('input', field => field.checked), false);
  await run.tab.$eval('input', field => { field.disabled = false; });
  await run.status('Finished');
  assert.deepEqual(await run.tab.$eval('input', field => [field.checked, field.dataset.clicks]), [true, '1']);
});

test('clicks the first visible text match when an earlier one is hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Ready' }], () => `
    <button id="hidden" hidden onclick="this.dataset.clicks = 1">Ready</button>
    <button id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>
    <button id="later" onclick="this.dataset.clicks = 1">Ready</button>`);
  if (!run) return;
  await run.start();
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  assert.equal(await clickCount(run, '#hidden'), 0);
  assert.equal(await clickCount(run, '#later'), 0);
});

test('continues promptly past a login step when its next target is visible', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#ready' }
  ], () => '<input type="password" hidden><button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  const started = Date.now();
  await run.start();
  await run.status('Finished');
  assert.ok(Date.now() - started < 4_000, 'The visible next target should bypass the five-second login timeout.');
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Clicked');
});

test('a Wait step after a login step does not hide the next target that shows sign-in is done', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'wait', seconds: 1 },
    { type: 'click', selector: '#ready' }
  ], () => '<input type="password" hidden><button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  const started = Date.now();
  await run.start();
  await run.status('Finished');
  assert.ok(Date.now() - started < 5_000, 'The visible target after the wait should bypass the five-second login timeout.');
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Clicked');
});

test('stops a playbook waiting for sign-in without delivering its next click', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#ready' }
  ], () => '<button id="ready" hidden onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  await run.start();
  await run.status('Step 1 of 2: Log in to fixture-login');
  assert.deepEqual(await run.message('runner.start'), { error: 'Stop the current run first.' });
  assert.deepEqual(await run.message('recorder.start'), { error: 'Stop the current run first.' });
  await run.stop();
  await run.status('Stopped');
  await run.tab.$eval('#ready', node => { node.hidden = false; });
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Ready');
});

test('names the failed runner step and does not run following steps', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'wait_for', selector: '#missing', timeout_ms: 200 },
    { type: 'click', selector: '#never' }
  ], () => '<p>Fixture is ready.</p><button id="never" onclick="document.title = \'ran\'">Never</button>');
  if (!run) return;
  await run.start();
  await run.status('Step 1 of 2: Wait for #missing — Could not find the element "#missing" on this page after 0.2 seconds.');
  assert.notEqual(await run.tab.title(), 'ran');
});

test('explains a timeout on a target that exists but stays hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', text: 'Webcasts', timeout_ms: 200 }],
    () => '<nav><div style="display:none"><a href="/webcasts">Webcasts</a></div></nav>');
  if (!run) return;
  await run.start();
  await run.status('Found "Webcasts", but it stayed hidden. It may only appear after a hover');
});

test('clicks a target inside a cross-origin embedded frame', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Play video' }], url => url === '/frame'
    ? '<button onclick="document.body.dataset.played = \'yes\'">Play video</button>'
    : `<iframe id="player" width="300" height="100"></iframe>
       <script>document.getElementById('player').src = location.origin.replace('127.0.0.1', 'localhost') + '/frame';</script>`);
  if (!run) return;
  await run.tab.waitForFunction(() => document.getElementById('player').contentWindow !== null);
  await run.start();
  await run.status('Finished');
  const frame = run.tab.frames().find(item => item.url().endsWith('/frame'));
  assert.ok(frame && new URL(frame.url()).hostname === 'localhost');
  assert.equal(await frame.evaluate(() => document.body.dataset.played), 'yes');
});

test('reports which step stopped when the replay tab closes', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.start();
  await run.status('Step 1 of 1: Wait for #missing');
  await run.tab.close();
  await run.status('Step 1 of 1: Wait for #missing — The replay tab closed.');
});

test('refuses to run while the recorder is active', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }],
    () => '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  assert.deepEqual(await run.message('recorder.start'), { ok: true });
  assert.deepEqual(await run.message('runner.start'), { error: 'Stop the current recording first.' });
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Ready');
  assert.deepEqual(await run.message('recorder.stop'), { ok: true });
});

test('adds a saved playbook to the Run picker without a manual refresh', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument(() => {
    const agent = { AgentConfigID: 'save-fixture', AgentName: 'Save fixture', UpdatedAt: 'initial',
      Agent: { playbooks: [{ name: 'existing', description: '', steps: [{ type: 'say', text: 'Existing' }] }] } };
    globalThis.fetch = async (url, request) => {
      if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected fixture request.');
      if (request.method === 'GET') return Response.json({ agent_configs: [agent] });
      const body = JSON.parse(request.body);
      if (request.method !== 'PUT' || body.agent_config_id !== agent.AgentConfigID) {
        throw new Error('Unexpected fixture write.');
      }
      agent.Agent = body.agent;
      agent.UpdatedAt = 'saved';
      return new Response(null, { status: 200 });
    };
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.evaluate(async () => {
    await chrome.storage.session.set({ recording: { id: 'save-recording', active: false, title: 'Save fixture',
      steps: [{ type: 'navigate', url: 'https://example.test/' }] } });
    await chrome.storage.local.set({ apiKey: 'save-fixture-key' });
  });
  await panel.reload();
  await panel.waitForSelector('#run-agent option[value="save-fixture"]', storedStep);
  await panel.select('#run-agent', 'save-fixture');
  await panel.select('#run-playbook', '0');
  await panel.click('#show-record');
  await panel.select('#destination', 'existing');
  await panel.select('#agent', 'save-fixture');
  await panel.type('#name', 'new-demo');
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#save-status', 'Playbook saved and verified.');
  await panel.click('#show-run');
  await panel.waitForFunction(() => [...document.querySelector('#run-playbook').options]
    .some(option => option.textContent === 'new-demo'), storedStep);
  assert.equal(await panel.$eval('#run-playbook', picker => picker.selectedOptions[0].textContent), 'existing');
  // Discard clears the save result, so a new recording does not look saved.
  await panel.click('#show-record');
  await panel.waitForSelector('#discard:enabled', storedStep);
  await panel.click('#discard');
  await panel.waitForFunction(() => document.getElementById('save-status').textContent === '', storedStep);
});

test('password-typed fields are tagged so a second sign-in on a field named code blocks the handoff', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <input id="user" type="email" aria-label="Email">
      <input id="password" type="password">
      <input id="otp" type="text" name="otp">
      <input id="code" type="password" name="code">
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { panel, fixture } = run;
  const password = 'local-fixture-password';
  async function stopAndInspect() {
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    return panel.evaluate(async () => {
      const { credentialKey, singleSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(['recording', credentialKey]);
      const fields = values.recording.passwordFields ?? [];
      return { single: singleSignIn(values.recording), fields: fields.length, distinct: new Set(fields).size,
        matches: values[credentialKey]?.field === fields[0] };
    });
  }

  await fixture.type('#user', 'fixture@example.test');
  await fixture.type('#password', password);
  await fixture.type('#otp', '123456');
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { single: true, fields: 1, distinct: 1, matches: true });

  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  await fixture.$eval('form', form => form.reset());
  await fixture.type('#user', 'fixture@example.test');
  await fixture.type('#password', password);
  await fixture.type('#code', 'second-account-password');
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { single: false, fields: 2, distinct: 2, matches: true });
});

async function oldPlaybooksPanel(t, stored) {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const panel = await loaded.browser.newPage();
  await panel.goto(`chrome-extension://${loaded.extensionId}/panel.html`);
  if (stored) {
    await panel.evaluate(values => chrome.storage.local.set(values), stored);
    await panel.reload();
  }
  await panel.click('#show-record');
  await panel.waitForSelector('#record', { visible: true });
  return panel;
}

test('Options reports verified retired-data cleanup and updates when a retry succeeds', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const page = await loaded.browser.newPage();
  await page.goto(`chrome-extension://${loaded.extensionId}/options.html`);
  const status = '#retired-cleanup-status';
  const verified = 'Retired settings and credentials have been cleared.';
  await waitPanelText(page, status, verified);
  await page.evaluate(() => chrome.storage.session.set({ retiredCleanupStatus: 'incomplete' }));
  await waitPanelText(page, status, 'Retired-data cleanup is incomplete. Chrome will retry.');
  await page.evaluate(() => chrome.storage.session.set({ retiredCleanupStatus: 'complete' }));
  await waitPanelText(page, status, verified);
});
const oldPlaybooksStored = panel => panel.evaluate(async () => (await chrome.storage.local.get('localPlaybookRoutes')).localPlaybookRoutes);
const oldPlaybooks = [{ name: 'old-route', description: 'Two tabs', steps: [{ action: 'click', selector: '#go' }] },
  { name: 'second-route', description: '', steps: [] }];

test('the Record tab hides the old playbooks notice when none are stored', { timeout: 45_000 }, async t => {
  const panel = await oldPlaybooksPanel(t);
  if (!panel) return;
  assert.equal(await panel.$eval('#old-playbooks', notice => notice.hidden), true);
});

async function stubOldPlaybookDownload(panel, behavior) {
  await panel.evaluate(mode => {
    const listeners = new Set();
    globalThis.emitDownloadChange = (id, current) => {
      for (const listener of listeners) listener({ id, state: { current } });
    };
    Object.defineProperty(chrome, 'downloads', { configurable: true, value: {
      async download(options) {
        globalThis.oldDownload = options;
        if (mode === 'rejected') throw new Error('Save dialog cancelled.');
        if (mode !== 'cancelled') return 42;
      },
      onChanged: {
        addListener: listener => listeners.add(listener),
        removeListener: listener => listeners.delete(listener)
      },
      async search({ id }) {
        globalThis.searchedDownload = id;
        return [{ id, state: 'in_progress' }];
      }
    } });
  }, behavior);
}

test('old playbooks offer Remove only after Chrome completes their JSON export', { timeout: 45_000 }, async t => {
  const panel = await oldPlaybooksPanel(t, { localPlaybookRoutes: oldPlaybooks, anthropicApiKey: 'sk-fixture',
    passwordVault: { secret: 'fixture' }, apiKey: 'kept-key' });
  if (!panel) return;
  await panel.waitForSelector('#old-playbooks', { visible: true });
  await waitPanelText(panel, '#old-playbooks-text',
    "2 playbooks from an earlier version can't run in MIA's browser. Download them as a file before they are removed.");
  assert.equal(await panel.$eval('#old-remove', button => button.hidden), true);
  await stubOldPlaybookDownload(panel, 'complete');
  await panel.click('#old-download');
  await panel.waitForFunction(() => globalThis.searchedDownload === 42 ||
    document.querySelector('#old-playbooks-text').textContent.startsWith('Downloaded'), storedStep);
  assert.equal(await panel.$eval('#old-remove', button => button.hidden), true, 'starting a download cannot enable Remove');
  assert.ok(await panel.evaluate(() => chrome.runtime.getManifest().permissions.includes('downloads')));
  const download = await panel.evaluate(async () => ({ ...globalThis.oldDownload,
    text: await (await fetch(globalThis.oldDownload.url)).text() }));
  assert.match(download.filename, /^browser-playbook-recorder-old-playbooks-\d{4}-\d{2}-\d{2}\.json$/);
  const file = JSON.parse(download.text);
  assert.deepEqual(Object.keys(file), ['exportedAt', 'version', 'playbooks']);
  assert.deepEqual(file.playbooks, oldPlaybooks);
  assert.ok(!Number.isNaN(Date.parse(file.exportedAt)));
  assert.match(file.version, /^\d+(\.\d+)*$/);
  assert.equal(download.text, JSON.stringify(file, null, 2));
  assert.doesNotMatch(download.text, /apiKey|password|vault|sk-fixture/i);
  await panel.evaluate(() => globalThis.emitDownloadChange(99, 'complete'));
  assert.equal(await panel.$eval('#old-remove', button => button.hidden), true, 'another download cannot enable Remove');
  await panel.evaluate(() => globalThis.emitDownloadChange(42, 'complete'));
  await waitPanelText(panel, '#old-playbooks-text', 'Downloaded. Remove them from the extension now?');
  assert.deepEqual(await oldPlaybooksStored(panel), oldPlaybooks, 'nothing is deleted by the download');
  assert.deepEqual(await panel.$$eval('#old-playbooks button', buttons => buttons.map(button => button.hidden)), [true, true, false]);
  await panel.click('#old-remove');
  await panel.waitForSelector('#old-playbooks', { hidden: true });
  assert.equal(await oldPlaybooksStored(panel), undefined);
  assert.equal(await panel.evaluate(async () => (await chrome.storage.local.get('apiKey')).apiKey), 'kept-key');
});

for (const outcome of ['interrupted', 'cancelled', 'rejected']) {
  test(`old playbooks survive a ${outcome} export without offering Remove`, { timeout: 45_000 }, async t => {
    const panel = await oldPlaybooksPanel(t, { localPlaybookRoutes: oldPlaybooks });
    if (!panel) return;
    await stubOldPlaybookDownload(panel, outcome);
    await panel.click('#old-download');
    if (outcome === 'interrupted') {
      await panel.waitForFunction(() => globalThis.searchedDownload === 42 ||
        document.querySelector('#old-playbooks-text').textContent.startsWith('Downloaded'), storedStep);
      await panel.evaluate(() => globalThis.emitDownloadChange(42, 'interrupted'));
    }
    await panel.waitForFunction(() => /^(Downloaded|Download did not finish)/.test(
      document.querySelector('#old-playbooks-text').textContent), storedStep);
    assert.equal(await panel.$eval('#old-playbooks-text', text => text.textContent), 'Download did not finish. Try again.');
    assert.equal(await panel.$eval('#old-remove', button => button.hidden), true);
    assert.equal(await panel.$eval('#old-download', button => button.disabled || button.hidden), false);
    assert.deepEqual(await oldPlaybooksStored(panel), oldPlaybooks);
  });
}

test('Delete without downloading keeps old playbooks on Cancel and deletes them after one confirm', { timeout: 45_000 }, async t => {
  const panel = await oldPlaybooksPanel(t, { localPlaybookRoutes: oldPlaybooks.slice(0, 1) });
  if (!panel) return;
  await waitPanelText(panel, '#old-playbooks-text',
    "1 playbook from an earlier version can't run in MIA's browser. Download them as a file before they are removed.");
  await panel.click('#old-delete');
  await panel.waitForSelector('#confirm[open]');
  await waitPanelText(panel, '#confirm-title', 'Delete old playbooks?');
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForSelector('#confirm:not([open])');
  assert.deepEqual(await oldPlaybooksStored(panel), oldPlaybooks.slice(0, 1));
  assert.equal(await panel.$eval('#old-playbooks', notice => notice.hidden), false);
  await panel.click('#old-delete');
  await panel.waitForSelector('#confirm[open]');
  await panel.click('#confirm-action');
  await panel.waitForSelector('#old-playbooks', { hidden: true });
  assert.equal(await oldPlaybooksStored(panel), undefined);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { draftDescription } from '../lib/describe.js';
import { credentialKey, keepCredential, newLoginFor, takeCredential } from '../lib/logins.js';
import { makeStep } from '../lib/recorder.js';
import { convertForReview } from '../lib/review.js';
import { createAgentWithPlaybook, miaClient, savePlaybook } from '../lib/save-browser.js';
import { retiredCleanupRetry, retiredCleanupStatus } from '../lib/retired-data.js';

const username = 'demo.user@example.com';
const password = 'Fixture-Pa55word!';

function fakeStorage() {
  const values = {};
  const keys = key => key == null ? Object.keys(values) : [key].flat();
  return {
    values,
    async get(key) { return structuredClone(Object.fromEntries(keys(key).filter(k => k in values).map(k => [k, values[k]]))); },
    async set(entries) { Object.assign(values, structuredClone(entries)); },
    async remove(key) { for (const k of keys(key)) delete values[k]; },
    async setAccessLevel() {}
  };
}

// A mocked MeetStream API that records every request body.
function fakeApi(configs) {
  const bodies = [];
  const api = miaClient('test-key', async (url, request) => {
    if (request.body) bodies.push(request.body);
    if (request.method === 'GET') return Response.json({ agent_configs: configs });
    const body = JSON.parse(request.body);
    if (request.method === 'POST') {
      configs.push({ AgentConfigID: 'new-agent', AgentName: body.agent_name, Agent: structuredClone(body.agent) });
      return Response.json({ agent_config_id: 'new-agent' });
    }
    const config = configs.find(item => item.AgentConfigID === body.agent_config_id);
    config.Agent = body.agent;
    config.UpdatedAt += '+';
    return new Response(null, { status: 200 });
  });
  return { api, bodies };
}

const template = () => ({
  AgentConfigID: 'template', AgentName: 'Template', UpdatedAt: 'v1', Mode: 'pipeline', Model: { model: 'fixture' },
  Agent: { instructions: 'Keep', playbooks: [], logins: [
    { name: 'used-login', kind: 'password', start_url: 'https://a.test/login', allowed_domains: ['a.test'], updated_at: 'x', status: 'saved' },
    { name: 'unused-login', kind: 'password', start_url: 'https://b.test/', allowed_domains: ['b.test'] }
  ] }
});
const playbook = (login, name = 'with-login') => ({ name, description: '', steps: [{ type: 'login', name: login }, { type: 'say', text: 'Hi' }] });

test('a new agent gets only the referenced login metadata, without credentials', async () => {
  const { api, bodies } = fakeApi([template()]);
  const result = await createAgentWithPlaybook(playbook('used-login'), { templateId: 'template', api, confirm: () => true });
  assert.deepEqual(result.logins, ['used-login']);
  const sent = JSON.parse(bodies[0]).agent.logins;
  assert.deepEqual(sent, [{ name: 'used-login', kind: 'password', start_url: 'https://a.test/login', allowed_domains: ['a.test'] }]);
  assert(!/username|password"\s*:/.test(bodies[0]));
  await assert.rejects(createAgentWithPlaybook(playbook('missing'), { templateId: 'template', api, confirm: () => true }),
    /referenced login is missing/);
});

test('the new agent fails verification when its logins are not stored', async () => {
  const configs = [template()];
  const { api } = fakeApi(configs);
  const create = api.create;
  api.create = async body => { const id = await create(body); delete configs.at(-1).Agent.logins; return id; };
  await assert.rejects(createAgentWithPlaybook(playbook('used-login'), { templateId: 'template', api, confirm: () => true }),
    /could not be verified/);
});

const signIn = {
  steps: [
    { type: 'navigate', url: 'https://app.example.com/sign-in?next=%2F' },
    makeStep({ type: 'change', field: { accessibleName: 'Email', css: '#email' }, value: username }),
    makeStep({ type: 'change', field: { type: 'password', css: '#pw' }, value: password }),
    makeStep({ type: 'click', field: { accessibleName: 'Sign in', text: 'Sign in', css: 'button' } }),
    { type: 'navigate', url: 'https://app.example.com/home' }
  ]
};

test('New login adds a metadata entry, and an existing agent keeps its other logins', async () => {
  const login = newLoginFor(signIn);
  assert.deepEqual(login, { name: 'app-example-com', kind: 'password',
    start_url: 'https://app.example.com/sign-in?next=%2F', allowed_domains: ['app.example.com'] });

  const bare = { ...template(), Agent: { instructions: 'Keep', playbooks: [] } };
  const created = fakeApi([bare]);
  const createdResult = await createAgentWithPlaybook(playbook(login.name),
    { templateId: 'template', api: created.api, confirm: () => true, newLogin: login });
  assert.equal(createdResult.createdLogin, true);
  assert.deepEqual(JSON.parse(created.bodies[0]).agent.logins, [login]);

  const configs = [template()];
  const existing = fakeApi(configs);
  const savedResult = await savePlaybook(playbook(login.name),
    { id: 'template', api: existing.api, storage: fakeStorage(), confirm: () => true, newLogin: login });
  assert.equal(savedResult.createdLogin, true);
  assert.deepEqual(configs[0].Agent.logins.map(entry => entry.name), ['used-login', 'unused-login', 'app-example-com']);
  assert.deepEqual(configs[0].Agent.logins[0], template().Agent.logins[0]);
  assert.deepEqual(configs[0].Agent.logins[2], login);
});

test('verified saves report a name already present in fresh agent data as an existing login', async () => {
  const newLogin = newLoginFor(signIn, 'used-login');
  const configs = [template()];
  const { api } = fakeApi(configs);
  const saved = await savePlaybook(playbook(newLogin.name),
    { id: 'template', api, storage: fakeStorage(), confirm: () => true, newLogin });
  assert.equal(saved.createdLogin, false);
  assert.deepEqual(configs[0].Agent.logins, template().Agent.logins);
  const created = await createAgentWithPlaybook(playbook(newLogin.name),
    { templateId: 'template', api, confirm: () => true, newLogin });
  assert.equal(created.createdLogin, false);
  assert.deepEqual(configs[1].Agent.logins[0].allowed_domains, ['a.test']);
});

// Background worker with a fake chrome API.
const session = fakeStorage();
const local = fakeStorage();
const listeners = {};
const on = name => ({ addListener: fn => { (listeners[name] ??= []).push(fn); }, removeListener: fn => {
  listeners[name] = listeners[name].filter(item => item !== fn);
} });
const alarms = new Set();
globalThis.indexedDB = {
  databases: async () => [],
  deleteDatabase() { const request = {}; queueMicrotask(() => request.onsuccess()); return request; }
};
globalThis.chrome = {
  runtime: { getURL: path => `chrome-extension://test/${path}`, onMessage: on('message'), onConnect: on('connect'), onInstalled: on('installed'),
    onStartup: on('startup') },
  storage: { session, local },
  sidePanel: { setPanelBehavior: async () => {} },
  scripting: { executeScript: async () => [] },
  tabs: {
    query: async () => [{ id: 7, windowId: 1, url: 'https://app.example.com/sign-in', title: 'Sign in', status: 'complete' }],
    sendMessage: async (_, message) => message.kind === 'recorder.activate' ? true : [],
    create: async () => ({ id: 9 }),
    get: async id => ({ id, windowId: 1, status: 'complete' }),
    onUpdated: on('updated'), onRemoved: on('removed'), onActivated: on('activated'), onDetached: on('detached')
  },
  windows: { WINDOW_ID_NONE: -1, onFocusChanged: on('windowFocus') },
  webNavigation: { onCommitted: on('committed'), onCompleted: on('completed'), onHistoryStateUpdated: on('history'),
    onReferenceFragmentUpdated: on('fragment'), onCreatedNavigationTarget: on('createdTarget') },
  alarms: { create: async name => { alarms.add(name); }, clear: async name => alarms.delete(name), onAlarm: on('alarm') }
};
await import('../background.js');

test('a worker retries unverified retired-data cleanup on its alarm', async t => {
  await new Promise(resolve => setImmediate(resolve));
  await local.set({ passwordVault: 'old' });
  const remove = local.remove;
  const blocked = t.mock.method(local, 'remove', async keys => {
    if (keys.includes('passwordVault')) throw new Error('remove failed');
    return remove(keys);
  });
  listeners.startup[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.values[retiredCleanupStatus], 'incomplete');
  assert.equal(alarms.has(retiredCleanupRetry), true);
  assert.equal(local.values.passwordVault, 'old');
  blocked.mock.restore();
  listeners.alarm[0]({ name: retiredCleanupRetry });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(local.values.passwordVault, undefined);
  assert.equal(session.values[retiredCleanupStatus], 'complete');
  assert.equal(alarms.has(retiredCleanupRetry), false);
});

const send = (message, sender) => new Promise(resolve => {
  const result = listeners.message[0](message, sender, resolve);
  if (result !== true) resolve(undefined);
});
const fromPanel = { url: 'chrome-extension://test/panel.html' };
const fromTab = { tab: { id: 7, windowId: 1 }, frameId: 0, url: 'https://app.example.com/sign-in' };
const fromDashboard = { tab: { id: 9 }, frameId: 0, url: 'https://app.meetstream.ai/agents?agent=new-agent&tab=logins' };
const requestId = 'fixture-request';
const openPasswordSave = (name = 'app-example-com', manual = false) => {
  const ownerRecordingId = session.values.recording?.id;
  return send({ kind: 'login.open', name, agentId: 'new-agent',
    recordingId: manual ? undefined : ownerRecordingId, ownerRecordingId, requestId }, fromPanel);
};

// The content script posts sign-in values on a 'credential' port.
async function postCredential(message, sender = fromTab) {
  let receive;
  const port = { name: 'credential', sender, disconnect() {}, onMessage: { addListener: fn => { receive = fn; } } };
  listeners.connect[0](port);
  receive(message);
  await send({ kind: 'recorder.secret', id: message.id }, sender);
}

// The content script tags each change typed into a field that was type=password with that field's id.
const signInField = 'sign-in-field';
const passwordFieldFor = step => step.selectors?.[0]?.[0] === 'aria/Password' ? signInField : undefined;

async function recordSignIn(user = username, paired = true) {
  assert.deepEqual(await send({ kind: 'recorder.start' }, fromPanel), { ok: true });
  const { id } = session.values.recording;
  for (const step of signIn.steps.slice(1, 4)) await send({ kind: 'recorder.step', id, step, passwordField: passwordFieldFor(step) }, fromTab);
  await postCredential({ id: 'other-recording', username: 'x', password: 'not-this' });
  await postCredential({ id, username: 'x', password: 'not-this' }, { ...fromTab, tab: { id: 8 } });
  assert.equal(session.values[credentialKey], undefined);
  await postCredential({ id, username: user, password, paired, field: signInField });
  assert.equal(session.values[credentialKey].password, password);
}

test('captured credentials stay in session storage and never reach recordings, steps, drafts, local storage or the API', async () => {
  await recordSignIn();
  assert(alarms.has('credential-expiry'));
  assert.deepEqual(await send({ kind: 'recorder.stop' }, fromPanel), { ok: true });
  assert.equal(session.values[credentialKey].password, password, 'a full sign-in is kept after Stop for the prefill');
  const recording = structuredClone(session.values.recording);

  const login = newLoginFor(recording);
  const { steps, report } = convertForReview(recording, login.name);
  assert.deepEqual(steps, [{ type: 'open', url: 'https://app.example.com/sign-in' }, { type: 'login', name: 'app-example-com' }]);
  const reviewed = { name: 'sign-in', description: draftDescription(recording, { name: 'sign-in' }), steps };
  const { api, bodies } = fakeApi([{ ...template(), Agent: { playbooks: [] } }]);
  await createAgentWithPlaybook(reviewed, { templateId: 'template', api, confirm: () => true, newLogin: login });

  assert(!JSON.stringify(recording).includes(password), 'password in recording');
  for (const [label, value] of Object.entries({ steps, report, description: reviewed.description, local: local.values, bodies })) {
    const text = JSON.stringify(value);
    assert(!text.includes(password), `password in ${label}`);
    assert(!text.includes(username), `username in ${label}`);
  }
});

test('the Logins tab gets the credential once, only in the opened tab, and session storage is then cleared', async () => {
  assert.deepEqual(await openPasswordSave(), { ok: true });
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, { ...fromDashboard, tab: { id: 10 } }), {});
  assert.deepEqual(await send({ kind: 'login.target' }, fromDashboard), { name: 'app-example-com', requestId });
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), { name: 'app-example-com', username, password, paired: true });
  assert.equal(session.values[credentialKey], undefined);
  assert(!alarms.has('credential-expiry'));
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), {});
});

const stored = () => session.values[credentialKey];
const discard = () => send({ kind: 'recorder.discard' }, fromPanel);

test('revokes a failed recorder start and reports a timed-out final flush', async t => {
  await discard();
  const sendToTab = chrome.tabs.sendMessage;
  const originalAny = AbortSignal.any;
  AbortSignal.any = undefined;
  t.after(() => {
    chrome.tabs.sendMessage = sendToTab;
    AbortSignal.any = originalAny;
  });
  const delayedReply = value => new Promise(resolve => setTimeout(() => resolve(value), 1_000));
  const sent = [];
  chrome.tabs.sendMessage = (tabId, message, options) => {
    sent.push(message);
    if (message.kind === 'recorder.activate') return delayedReply(true);
    return sendToTab(tabId, message, options);
  };
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const attachTimeout = t.mock.method(AbortSignal, 'timeout', () => realTimeout(25));
  const failed = await send({ kind: 'recorder.start' }, fromPanel);
  assert.deepEqual(attachTimeout.mock.calls[0].arguments, [10_000]);
  attachTimeout.mock.restore();
  assert.deepEqual(failed, {
    error: 'The recorder could not attach to this page. Try again after it finishes loading.'
  });
  assert.equal(session.values.recording, undefined);
  assert.equal(sent[0].kind, 'recorder.activate');
  assert(Number.isFinite(sent[0].expiresAt));
  assert.deepEqual(sent[1], { kind: 'recorder.deactivate', id: sent[0].id, flush: false });

  chrome.tabs.sendMessage = (tabId, message, options) => message.kind === 'recorder.deactivate'
    ? delayedReply([{ step: signIn.steps[2], passwordField: signInField }]) : sendToTab(tabId, message, options);
  await recordSignIn();
  assert.deepEqual(await send({ kind: 'recorder.stop' }, fromPanel), { ok: true });
  assert.equal(session.values.recording.active, false);
  assert.equal(session.values.recording.notice, 'Recording stopped. Some final changes could not be saved.');
  assert.equal(stored(), undefined);
  assert.deepEqual(await openPasswordSave(), { ok: true });
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), { name: 'app-example-com' });
  await discard();
});

test('manual fallback clears only its own stopped recording credential', async () => {
  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave('app-example-com', true);
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), {});
  await send({ kind: 'login.prefilled', requestId }, fromDashboard);
  assert.equal(stored(), undefined);

  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave('app-example-com', true);
  await recordSignIn('new.user@example.com');
  await send({ kind: 'recorder.stop' }, fromPanel);
  await send({ kind: 'login.prefilled', requestId }, fromDashboard);
  assert.equal(stored()?.recordingId, session.values.recording.id);
  assert.equal(stored()?.username, 'new.user@example.com');
  await discard();
});

test('a stale Logins tab cannot consume or clear the next recording credential', async () => {
  for (const kind of ['login.prefill', 'login.prefilled']) {
    await recordSignIn();
    await send({ kind: 'recorder.stop' }, fromPanel);
    await openPasswordSave();
    await recordSignIn('new.user@example.com');
    await send({ kind: 'recorder.stop' }, fromPanel);

    assert.deepEqual(await send({ kind, requestId }, fromDashboard), {});
    assert.equal(stored()?.username, 'new.user@example.com');
    await send({ kind: 'login.prefilled', requestId }, fromDashboard);
    assert.equal(session.values.prefillTarget, undefined);
    await discard();
  }
});

test('a recording with multiple password changes takes the manual path', async () => {
  await recordSignIn();
  const { id } = session.values.recording;
  await send({ kind: 'recorder.step', id, step: signIn.steps[2] }, fromTab);
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave();
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), {});
  assert.deepEqual(await send({ kind: 'login.submit', requestId }, fromDashboard), {});
  await send({ kind: 'login.prefilled', requestId }, fromDashboard);
  assert.equal(stored(), undefined);
  await discard();
});

test('a credential already handed off cannot be submitted after a new recording starts', async () => {
  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave();
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), { name: 'app-example-com', username, password, paired: true });

  await recordSignIn('new.user@example.com');
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.deepEqual(await send({ kind: 'login.submit', requestId }, fromDashboard), {});
  await send({ kind: 'login.prefilled', requestId }, fromDashboard);
  assert.equal(stored()?.username, 'new.user@example.com');
  await discard();
});

test('a credential already handed off cannot be submitted after it expires', async t => {
  let clock = Date.UTC(2026, 11, 11, 9, 0);
  t.mock.method(Date, 'now', () => clock);
  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave();
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), { name: 'app-example-com', username, password, paired: true });
  clock += 10 * 60_000;
  assert.deepEqual(await send({ kind: 'login.submit', requestId }, fromDashboard), {});
  await discard();
});

test('Stop clears a capture with no username+password pair and keeps a full pair', async () => {
  await recordSignIn('');
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.equal(stored(), undefined);
  await discard();

  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.deepEqual([stored().username, stored().password], [username, password]);
  await discard();
});

test('a new capture replaces the previous pair', async () => {
  await recordSignIn();
  await postCredential({ id: session.values.recording.id, username: 'second.user', password: 'Second-Pa55' });
  assert.deepEqual(Object.keys(session.values).filter(key => key === credentialKey), [credentialKey]);
  assert.deepEqual([stored().username, stored().password], ['second.user', 'Second-Pa55']);
  await discard();
});

test('a kept pair is cleared by Discard recording, a new recording, save without login, and a not-found prefill', async () => {
  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await discard();
  assert.deepEqual(Object.keys(session.values).filter(key => key !== retiredCleanupStatus), [], 'Discard recording');

  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await send({ kind: 'recorder.start' }, fromPanel);
  assert.equal(stored(), undefined, 'new recording');
  await discard();

  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.deepEqual(await send({ kind: 'login.forget' }, fromPanel), { ok: true });
  assert.equal(stored(), undefined, 'saved without a login step');
  assert.deepEqual(await send({ kind: 'login.forget' }, fromTab), undefined, 'only the panel may ask');
  await discard();

  await recordSignIn();
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave();
  await send({ kind: 'login.target' }, fromDashboard);
  await send({ kind: 'login.prefilled', name: 'app-example-com', ok: false, requestId }, fromDashboard);
  assert.equal(stored(), undefined, 'prefill ran without finding the form');
  assert.equal(session.values.prefillTarget, undefined);
  await discard();
});

test('a captured pair expires 10 minutes after capture, not after Stop (fake clock)', async t => {
  let clock = Date.UTC(2026, 11, 11, 9, 0);
  t.mock.method(Date, 'now', () => clock);
  const created = [];
  t.mock.method(chrome.alarms, 'create', async (name, info) => { created.push([name, info]); alarms.add(name); });

  await recordSignIn();
  assert.equal(stored().expiresAt, clock + 10 * 60_000);
  assert.deepEqual(created, [['credential-expiry', { delayInMinutes: 10 }]]);
  clock += 9 * 60_000;
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.equal(stored().expiresAt, Date.UTC(2026, 11, 11, 9, 10), 'Stop does not restart the clock');

  clock += 60_000;
  await openPasswordSave();
  assert.deepEqual(await send({ kind: 'login.prefill', requestId }, fromDashboard), { name: 'app-example-com' }, 'expired pair is not handed out');
  assert.equal(stored(), undefined);

  await recordSignIn();
  for (const listener of listeners.alarm) listener({ name: 'credential-expiry' });
  await send({ kind: 'recorder.stop' }, fromPanel);
  assert.equal(stored(), undefined, 'the expiry alarm clears the pair');
  await discard();

  const storage = fakeStorage();
  await keepCredential(storage, { username, password }, 0);
  assert.deepEqual(await takeCredential(storage, 10 * 60_000 - 1), { username, password, paired: false });
  await keepCredential(storage, { username, password }, 0);
  assert.equal(await takeCredential(storage, 10 * 60_000), undefined);
  assert.deepEqual(storage.values, {});
});

// A minimal DOM for the fixture: enough for the prefill script's queries.
function parse(html) {
  const make = (localName, attributes = {}, parentElement = null) => ({
    localName, attributes, parentElement, children: [], events: [], clicks: 0, value: attributes.value ?? '',
    get id() { return this.attributes.id ?? ''; },
    get form() {
      if (!['input', 'button'].includes(this.localName)) return undefined;
      return this.attributes.form ? root.querySelectorAll('form').find(form => form.id === this.attributes.form) : this.closest('form');
    },
    get disabled() { return Object.hasOwn(this.attributes, 'disabled'); },
    get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    querySelectorAll(selector) {
      const found = [];
      const walk = node => node.children.forEach(child => {
        if (typeof child === 'string') return;
        if (child.matches(selector)) found.push(child);
        walk(child);
      });
      walk(this);
      return found;
    },
    matches(selector) {
      return selector.split(', ').some(part => part === '*' || part === this.localName ||
        (part === '.card' && this.attributes.class === 'card') ||
        (part === ':disabled' && this.disabled) ||
        (part === '[role="button"]' && this.attributes.role === 'button'));
    },
    closest(selector) { let node = this; while (node && !node.matches(selector)) node = node.parentElement; return node; },
    contains(element) { return this.querySelectorAll('*').includes(element); },
    dispatchEvent(event) { this.events.push(event.type); return true; },
    click() { this.clicks++; }
  });
  const root = make('#document');
  let current = root;
  for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi)) {
    if (text !== undefined) { current.children.push(text); continue; }
    if (close) { current = current.parentElement; continue; }
    const element = make(tag, Object.fromEntries([...attrs.matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)].map(([, k, v]) => [k, v ?? ''])), current);
    current.children.push(element);
    if (tag !== 'input') current = element;
  }
  return root;
}

test('the fill helper fills the named card and does nothing when no card matches', async () => {
  delete globalThis.miaFillLogin;
  await import('../prefill.js');
  const fill = globalThis.miaFillLogin;
  const credential = { username, password, paired: true };
  const html = await readFile(new URL('./fixtures/logins-tab.html', import.meta.url), 'utf8');

  const page = parse(html);
  const inputs = page.querySelectorAll('input');
  assert.equal(fill(page, 'app-example-com', credential), true);
  const byName = name => inputs.find(input => input.attributes.name === name);
  assert.equal(byName('field-a').value, username);
  assert.equal(byName('field-b').value, password);
  assert.equal(byName('field-c').value, '');
  assert.deepEqual(byName('field-b').events, ['input', 'change']);
  assert.deepEqual(inputs.filter(input => input.value !== (input.attributes.value ?? ''))
    .map(input => input.attributes.name), ['field-a', 'field-b']);
  assert.deepEqual(inputs.filter(input => input.events.length).map(input => input.attributes.name), ['field-a', 'field-b']);

  const labelled = parse(html);
  assert.equal(fill(labelled, 'probe-login', credential), true);
  const byId = id => labelled.querySelectorAll('input').find(input => input.id === id);
  assert.deepEqual([byId('u1').value, byId('p1').value, byId('t1').value], [username, password, '']);

  for (const page of [labelled, parse(html)]) {
    assert.equal(page.querySelectorAll('button').reduce((sum, button) => sum + button.clicks, 0), 0);
  }
  const fallback = parse(html.replace('UsErNaMe *', 'Account'));
  assert.equal(fill(fallback, 'app-example-com', credential), true);
  assert.deepEqual(fallback.querySelectorAll('input').filter(input => input.events.length)
    .map(input => input.attributes.name), ['field-a', 'field-b']);

  const noEmptyUser = parse(html.replace('UsErNaMe *', 'Account').replace('name="field-a"', 'name="field-a" value="occupied"'));
  assert.equal(fill(noEmptyUser, 'app-example-com', credential), false);
  assert(noEmptyUser.querySelectorAll('input').every(input => input.value === (input.attributes.value ?? '') && !input.events.length));

  const untouched = parse(html);
  for (const name of ['example', 'missing-login', '']) assert.equal(fill(untouched, name, credential), false);
  assert.equal(fill(untouched, 'app-example-com', {}), false);
  assert.equal(fill(null, 'app-example-com', credential), false);
  assert(untouched.querySelectorAll('input').every(input => input.value === (input.attributes.value ?? '') && !input.events.length));
});

const prefillSource = await readFile(new URL('../prefill.js', import.meta.url), 'utf8');
const loginsPage = await readFile(new URL('./fixtures/logins-tab.html', import.meta.url), 'utf8');

for (const [outcome, expected] of [
  ['saved-message', { ok: true, saved: true, reason: undefined }],
  ['cleared-without-message', { ok: true, saved: false, reason: 'unconfirmed' }],
  ['existing-saved-message', { ok: true, saved: false, reason: 'unconfirmed' }],
  ['different-card', { ok: true, saved: false, reason: 'ambiguous-save' }],
  ['missing-button', { ok: true, saved: false, reason: 'ambiguous-save' }],
  ['two-save-buttons', { ok: true, saved: false, reason: 'ambiguous-save' }],
  ['different-form', { ok: true, saved: false, reason: 'ambiguous-save' }],
  ['formless-with-other-button', { ok: true, saved: false, reason: 'ambiguous-save' }],
  ['formless-unique-button', { ok: true, saved: true, reason: undefined }],
  ['failed', { ok: true, saved: false, reason: 'error' }],
  ['error-in-login-name', { ok: true, saved: true, reason: undefined }],
  ['heading-only', { ok: true, saved: true, reason: undefined }],
  ['card-changed', { ok: true, saved: false, reason: 'unconfirmed' }],
  ['expired-before-click', { ok: true, saved: false, reason: 'unconfirmed' }],
  ['unconfirmed', { ok: true, saved: false, reason: 'unconfirmed' }],
  ['missing-field', { ok: false, saved: false, reason: undefined }],
  ['unpaired-credential', { ok: false, saved: false, reason: undefined }],
  ['label-only-match', { ok: false, saved: false, reason: undefined }],
  ['duplicate-login-name', { ok: false, saved: false, reason: undefined }]
]) {
  test(`the Logins tab reports ${outcome} and clears the credential`, async () => {
    const name = { 'error-in-login-name': 'error-monitor', 'label-only-match': 'username' }[outcome] ?? 'app-example-com';
    let html = outcome === 'error-in-login-name' ? loginsPage.replaceAll('app-example-com', name) : loginsPage;
    if (outcome === 'duplicate-login-name') html = html.replaceAll('probe-login', name);
    if (outcome === 'two-save-buttons') html = html.replace('</form>', '<button>Save</button></form>');
    if (outcome === 'different-form') html = html.replace('id="save-app"', 'id="save-app" form="other"') + '<form id="other"></form>';
    if (outcome.startsWith('formless-')) html = html.replace('<form id="app-credentials">', '<div>').replace('</form>', '</div>');
    if (outcome === 'formless-unique-button') html = html.replace('<button type="button">Remove login app-example-com</button>', '');
    if (outcome === 'existing-saved-message') html = html.replace('No password saved yet.', 'Saved');
    const page = parse(html);
    const byId = id => page.querySelectorAll('*').find(element => element.id === id);
    const field = page.querySelectorAll('input').find(input => input.attributes.name === 'field-b');
    const saveButton = byId('save-app');
    const otherSaveButton = byId('save-probe');
    const remove = element => {
      const children = element.parentElement.children;
      children.splice(children.indexOf(element), 1);
    };
    const shouldClick = expected.saved || ['cleared-without-message', 'existing-saved-message', 'failed', 'unconfirmed'].includes(outcome);
    delete saveButton.attributes.disabled;
    if (outcome === 'different-card' || outcome === 'missing-field') delete otherSaveButton.attributes.disabled;
    if (outcome === 'missing-button' || outcome === 'different-card') remove(saveButton);
    if (outcome === 'missing-field') remove(field);
    if (outcome === 'heading-only') remove(byId('login-name-2').parentElement);

    let clock = 0;
    let clickTime;
    let frames = 0;
    let clickState;
    const delays = [];
    saveButton.click = () => {
      saveButton.clicks++;
      clickState = { frames, filled: field.value === password, credentialPresent: Boolean(stored()) };
      if (outcome === 'cleared-without-message') field.value = '';
      if (expected.saved) byId('save-status').children = ['Saved'];
      if (outcome === 'failed') byId('save-status').children = ['Failed'];
    };

    await recordSignIn(username, outcome !== 'unpaired-credential');
    await send({ kind: 'recorder.stop' }, fromPanel);
    await openPasswordSave(name);
    const report = await new Promise(resolve => {
      runInNewContext(prefillSource, {
        document: page, Event, Date: { now: () => clickTime ?? Date.now() },
        performance: { now: () => clock },
        requestAnimationFrame: callback => {
          frames++;
          if (outcome === 'card-changed') remove(field);
          queueMicrotask(callback);
        },
        setTimeout: (callback, delay) => { delays.push(delay); clock += delay; queueMicrotask(callback); },
        chrome: { runtime: { id: 'test', sendMessage: async message => {
          const response = await send(message, fromDashboard);
          if (outcome === 'expired-before-click' && message.kind === 'login.submit') clickTime = response.expiresAt;
          if (message.kind === 'login.prefilled') resolve({ ...message });
          return response;
        } } }
      });
    });
    assert.deepEqual(report, { kind: 'login.prefilled', name, ...expected, requestId });
    assert.equal(saveButton.clicks, Number(shouldClick));
    assert.equal(page.querySelectorAll('button').filter(button => button !== saveButton).every(button => button.clicks === 0), true);
    assert.equal(stored(), undefined);
    if (shouldClick) assert.deepEqual(clickState, { frames: 1, filled: true, credentialPresent: false });
    if (outcome === 'expired-before-click') assert.ok(Number.isFinite(clickTime), 'the tab received an approval deadline');
    if (outcome === 'unconfirmed') assert.deepEqual(delays, Array(40).fill(250));
    if (expected.reason === 'ambiguous-save') assert.equal(field.value, password);
    if (outcome === 'unpaired-credential') assert.equal(field.value, '');
  });
}

async function prefillAfterStop() {
  await send({ kind: 'recorder.stop' }, fromPanel);
  await openPasswordSave();
  return send({ kind: 'login.prefill', requestId }, fromDashboard);
}

test('two sign-ins, the second on a password field named code, release no credential', async () => {
  await recordSignIn();
  const { id } = session.values.recording;
  await send({ kind: 'recorder.step', id, step: signIn.steps[1] }, fromTab);
  await send({ kind: 'recorder.step', id, step: { type: 'change', selectors: [['aria/Secret']], value: '', redacted: true },
    passwordField: 'second-sign-in-field' }, fromTab);
  const reply = await prefillAfterStop();
  assert.deepEqual(reply, {});
  assert(!JSON.stringify(reply).includes(password));
  await send({ kind: 'login.prefilled', requestId }, fromDashboard);
  assert.equal(stored(), undefined);
  await discard();
});

test('one sign-in plus a separate one-time code text field still hands off the credential', async () => {
  await recordSignIn();
  const { id } = session.values.recording;
  await send({ kind: 'recorder.step', id, step: { type: 'change', selectors: [['aria/Secret']], value: '', redacted: true } }, fromTab);
  assert.deepEqual(await prefillAfterStop(), { name: 'app-example-com', username, password, paired: true });
  await discard();
});

test('a lone password field named code is not a sign-in password and gets no handoff', async () => {
  assert.deepEqual(await send({ kind: 'recorder.start' }, fromPanel), { ok: true });
  const { id } = session.values.recording;
  await send({ kind: 'recorder.step', id, step: signIn.steps[1] }, fromTab);
  await send({ kind: 'recorder.step', id, step: { type: 'change', selectors: [['aria/Secret']], value: '', redacted: true },
    passwordField: signInField }, fromTab);
  await send({ kind: 'recorder.step', id, step: signIn.steps[3] }, fromTab);
  assert.deepEqual(await prefillAfterStop(), {});
  await discard();
});

test('a credential from a different password field than the recorded one is not released', async () => {
  await recordSignIn();
  await postCredential({ id: session.values.recording.id, username, password, paired: true, field: 'another-field' });
  assert.deepEqual(await prefillAfterStop(), {});
  await discard();
});

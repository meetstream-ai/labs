import assert from 'node:assert/strict';
import test from 'node:test';
import { oldPlaybooksKey, removeRetiredData, retiredLocalKeys, retiredSessionKeys } from '../lib/retired-data.js';

const area = values => ({
  values,
  async get() { return structuredClone(values); },
  async set(items) { Object.assign(values, structuredClone(items)); },
  async remove(keys) { for (const key of keys) delete values[key]; }
});

test('an update deletes the data of removed features and keeps the rest', async () => {
  const kept = { apiKey: 'kept-key', orangeHighlight: true, 'miaMeetLaunch:abc-defg-hij': { status: 'sent' } };
  const local = area({ ...kept, ...Object.fromEntries(retiredLocalKeys.map(key => [key, 'old'])),
    'miaMeetLaunch:zoom:87150426398': {}, 'miaMeetLaunch:teams:9876543210123': {} });
  const session = area({ recording: { id: 'kept' }, ...Object.fromEntries(retiredSessionKeys.map(key => [key, 'old'])) });
  const cleared = [];
  const deleted = [];
  const indexedDB = { databases: async () => [], deleteDatabase(name) {
    deleted.push(name);
    const request = {};
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  assert.equal(await removeRetiredData({ local, session, alarms: { clear: async name => cleared.push(name) }, indexedDB }), true);
  assert.deepEqual(local.values, kept);
  assert.deepEqual(session.values, { recording: { id: 'kept' } });
  assert.deepEqual(cleared, ['meet-listen-check']);
  assert.deepEqual(deleted, ['playbook-password-vault']);
});

const cleanup = local => removeRetiredData({ local, session: area({}), alarms: { clear: async () => {} },
  indexedDB: { databases: async () => [], deleteDatabase() { const request = {}; queueMicrotask(() => request.onsuccess()); return request; } } });

test('an update keeps stored old playbooks for the panel export and still removes every other retired key', async () => {
  const playbooks = [{ name: 'old-route', description: '', steps: [] }];
  const local = area({ ...Object.fromEntries(retiredLocalKeys.map(key => [key, 'old'])), [oldPlaybooksKey]: playbooks,
    'miaMeetLaunch:zoom:87150426398': {} });
  await cleanup(local);
  assert.deepEqual(local.values, { [oldPlaybooksKey]: playbooks });
});

test('an update removes an empty or missing old playbook list as before', async () => {
  const empty = area({ [oldPlaybooksKey]: [], passwordVault: 'old' });
  await cleanup(empty);
  assert.deepEqual(empty.values, {});
  const missing = area({ passwordVault: 'old' });
  await cleanup(missing);
  assert.deepEqual(missing.values, {});
});

test('an update keeps the old highlight opt-out before removing the pacing setting', async () => {
  const local = area({ presenterPacing: { enabled: true, seconds: 3, highlight: false }, apiKey: 'kept-key' });
  await cleanup(local);
  assert.deepEqual(local.values, { apiKey: 'kept-key', orangeHighlight: false });
});

test('a failed highlight move keeps the pacing setting for the next cleanup and removes the rest', async () => {
  const local = area({ presenterPacing: { highlight: false }, passwordVault: 'old' });
  local.set = async () => { throw new Error('quota'); };
  await cleanup(local);
  assert.deepEqual(local.values, { presenterPacing: { highlight: false } });
});

test('reports incomplete cleanup and retries after a failed local read and a blocked vault', async () => {
  const local = area({ passwordVault: 'old' });
  const get = local.get;
  let readsBlocked = true;
  local.get = async () => {
    if (readsBlocked) throw new Error('read failed');
    return get();
  };
  const session = area({ meetListening: 'old' });
  let vaultExists = true;
  let vaultBlocked = true;
  const indexedDB = {
    async databases() { return vaultExists ? [{ name: 'playbook-password-vault' }] : []; },
    deleteDatabase() {
      const request = {};
      queueMicrotask(() => {
        if (vaultBlocked) request.onblocked();
        else {
          vaultExists = false;
          request.onsuccess();
        }
      });
      return request;
    }
  };
  const args = { local, session, alarms: { clear: async () => {} }, indexedDB };
  assert.equal(await removeRetiredData(args), false);
  assert.deepEqual(session.values, {}, 'session cleanup still runs after the local read fails');
  assert.equal(local.values.passwordVault, 'old');
  assert.equal(vaultExists, true);
  readsBlocked = false;
  vaultBlocked = false;
  assert.equal(await removeRetiredData(args), true);
  assert.deepEqual(local.values, {});
  assert.equal(vaultExists, false);
});

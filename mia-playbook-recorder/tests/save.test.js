import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { miaClient, restoreBackup, savePlaybook } from '../src/save.js';

const existing = { name: 'existing', description: 'Existing', steps: [{ type: 'say', text: 'existing' }] };
const playbook = { name: 'demo', description: 'Demo', steps: [{ type: 'say', text: 'hello' }] };
const original = {
  AgentConfigID: 'agent-id', AgentName: 'Agent Name', UpdatedAt: '2026-12-10T00:00:00Z',
  Agent: { playbooks: [existing], logins: [], unrelated: { retained: true } }
};

async function harness(t, responses) {
  const backupDir = await mkdtemp(join(tmpdir(), 'mia-save-'));
  t.after(() => rm(backupDir, { recursive: true, force: true }));
  const calls = [];
  const writes = [];
  const api = miaClient('mock-token', async (url, { method, headers, body }) => {
    assert.equal(url, 'https://api.meetstream.ai/api/v1/mia');
    assert.equal(headers.Authorization, 'Token mock-token');
    calls.push(method);
    if (method === 'PUT') {
      writes.push(JSON.parse(body));
      return new Response(null, { status: 204 });
    }
    return Response.json({ agent_configs: responses.shift() });
  });
  return { api, id: original.AgentConfigID, yes: true, log: () => {}, backupDir,
    now: () => new Date('2026-12-10T00:00:00Z'), calls, writes };
}

test('saves the full backup before confirmation and PUTs the complete Agent section', async t => {
  const updated = { ...original, Agent: { ...original.Agent, playbooks: [existing, playbook] } };
  const options = await harness(t, [[original], [original], [updated]]);
  const path = await savePlaybook(playbook, { ...options, yes: false, confirm: async () => {
    assert.deepEqual(await readdir(options.backupDir), ['agent-id-2026-12-10T00-00-00.000Z.json']);
    assert.deepEqual(options.calls, ['GET']);
    return true;
  } });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), original);
  assert.deepEqual(options.calls, ['GET', 'GET', 'PUT', 'GET']);
  assert.deepEqual(options.writes, [{ agent_config_id: original.AgentConfigID, agent: updated.Agent }]);
});

test('aborts when UpdatedAt changes after the backup', async t => {
  const options = await harness(t, [[original], [{ ...original, UpdatedAt: 'later' }]]);
  await assert.rejects(savePlaybook(playbook, options), /Agent changed, re-run/);
  assert.equal((await readdir(options.backupDir)).length, 1);
  assert.deepEqual(options.calls, ['GET', 'GET']);
});

test('restores the backup when GET verification finds a missing previous playbook', async t => {
  const broken = { ...original, Agent: { ...original.Agent, playbooks: [playbook] } };
  const options = await harness(t, [[original], [original], [broken]]);
  await assert.rejects(savePlaybook(playbook, options), /restored from backup/);
  assert.deepEqual(options.calls, ['GET', 'GET', 'PUT', 'GET', 'PUT']);
  assert.deepEqual(options.writes.at(-1), { agent_config_id: original.AgentConfigID, agent: original.Agent });
});

test('looks up an exact AgentConfigID and honors cancellation for save and restore', async t => {
  const missing = await harness(t, [[{ ...original, AgentConfigID: 'other', AgentName: original.AgentConfigID }]]);
  await assert.rejects(savePlaybook(playbook, missing), /AgentConfigID was not found/);
  assert.deepEqual(await readdir(missing.backupDir), []);

  const options = await harness(t, [[original]]);
  const declined = { ...options, yes: false, confirm: async () => false };
  await assert.rejects(savePlaybook(playbook, declined), /Save cancelled/);
  await assert.rejects(restoreBackup(original, declined), /Restore cancelled/);
  assert.deepEqual(options.calls, ['GET']);

  await restoreBackup(original, { ...options, yes: false, confirm: async () => true });
  assert.deepEqual(options.writes, [{ agent_config_id: original.AgentConfigID, agent: original.Agent }]);
});

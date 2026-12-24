import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanAgentPlaybooks, mergePlaybook, validatePlaybook, verifySave } from './core/playbook.js';

const endpoint = 'https://api.meetstream.ai/api/v1/mia';
const validAgent = config => config?.Agent && typeof config.Agent === 'object' && !Array.isArray(config.Agent);

export function miaClient(apiKey, fetchImpl = fetch) {
  if (!apiKey?.trim()) throw new Error('Set MEETSTREAM_API_KEY before contacting MeetStream.');
  async function request(method, body) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method,
        headers: {
          Authorization: 'Token ' + apiKey,
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      });
    } catch {
      throw new Error('MeetStream ' + method + ' request failed.');
    }
    if (!response.ok) throw new Error('MeetStream ' + method + ' failed (HTTP ' + response.status + ').');
    return response;
  }

  return {
    async get(id) {
      const response = await request('GET');
      const data = await response.json().catch(() => null);
      if (!Array.isArray(data?.agent_configs)) throw new Error('MeetStream returned an invalid agent list.');
      const config = data.agent_configs.find(agent => agent?.AgentConfigID === id);
      if (!config) throw new Error('AgentConfigID was not found.');
      if (!validAgent(config)) throw new Error('The stored Agent section is invalid.');
      return config;
    },
    async put(id, agent) {
      await request('PUT', { agent_config_id: id, agent });
    }
  };
}

function validateAgentId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) {
    throw new Error('Provide a valid AgentConfigID.');
  }
}

export async function savePlaybook(playbook, {
  id, api, yes = false, confirm, log = console.log, backupDir = 'backups', now = () => new Date()
}) {
  validatePlaybook(playbook);
  validateAgentId(id);
  const before = await api.get(id);
  const timestamp = now().toISOString().replace(/:/g, '-');
  const backupPath = join(backupDir, id + '-' + timestamp + '.json');
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await writeFile(backupPath, JSON.stringify(before, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

  const agent = mergePlaybook(before.Agent, playbook);
  log((before.AgentName ?? id) + ': ' + (agent.playbooks.length - 1) + ' → ' + agent.playbooks.length + ' playbooks');
  if (!yes && !await confirm()) throw new Error('Save cancelled.');

  if (typeof before.UpdatedAt !== 'string' || (await api.get(id)).UpdatedAt !== before.UpdatedAt) {
    throw new Error('Agent changed, re-run.');
  }
  await api.put(id, agent);

  let verified = false;
  try {
    verified = verifySave(before.Agent, (await api.get(id)).Agent, playbook);
  } catch {
    // A failed read also prevents verification.
  }
  if (!verified) {
    try {
      // MeetStream rejects the old delay keys, so the rollback writes the cleaned form.
      await api.put(id, cleanAgentPlaybooks(before.Agent));
    } catch {
      throw new Error('Save verification failed and the restore request failed. Backup: ' + backupPath);
    }
    throw new Error('Save verification failed; restored from backup. Backup: ' + backupPath);
  }
  log('Save verified. Backup: ' + backupPath);
  return backupPath;
}

export async function restoreBackup(backup, { api, yes = false, confirm, log = console.log }) {
  validateAgentId(backup?.AgentConfigID);
  if (!validAgent(backup)) throw new Error('Backup must contain the full agent config.');
  log('Restore the Agent section for ' + (backup.AgentName ?? backup.AgentConfigID) + '.');
  if (!yes && !await confirm()) throw new Error('Restore cancelled.');
  await api.put(backup.AgentConfigID, cleanAgentPlaybooks(backup.Agent));
  log('Restored from backup.');
}

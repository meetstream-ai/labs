import { cleanAgentPlaybooks, mergePlaybook, validatePlaybook, verifySave } from '../core/playbook.js';
import { loginMetadata, referencedLogins } from './logins.js';

const endpoint = 'https://api.meetstream.ai/api/v1/mia';
export const keySetting = 'apiKey';

function validateId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) throw new Error('Choose a valid AgentConfigID.');
}

function firstErrorMessage(value) {
  for (const item of Array.isArray(value) ? value : [value]) {
    for (const message of [item, item?.msg, item?.message]) {
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
  }
}

function structuredErrorReason(data) {
  const reason = firstErrorMessage(data?.detail) || firstErrorMessage(data?.message) || firstErrorMessage(data?.error);
  if (reason || !isRecord(data)) return reason;
  for (const [field, value] of Object.entries(data)) {
    if (!/^[\w.-]+$/.test(field) || /^(input|value|request|body|type|status|code)$|authorization|headers?|password|secret|token|api[_-]?key|cookie/i.test(field)) continue;
    const message = firstErrorMessage(value);
    if (message) return message;
  }
}

async function readErrorBody(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 8192) {
        void reader.cancel().catch(() => {});
        return '';
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return '';
  } finally {
    reader.releaseLock();
  }
}

const sensitiveHeader = name => /authorization|cookie|key|token|secret|password/i.test(name);
const maskedHeader = value => typeof value === 'string' && value.startsWith('****');

function sensitiveToolHeaderValues(agent) {
  const values = new Set();
  for (const section of [agent?.custom_functions, agent?.mcp_servers]) {
    if (!Array.isArray(section) && !isRecord(section)) continue;
    for (const tool of Object.values(section)) {
      if (!isRecord(tool?.headers)) continue;
      for (const [name, value] of Object.entries(tool.headers)) {
        if (!sensitiveHeader(name)) continue;
        if (typeof value === 'string' && value.trim().length >= 6) values.add(value.trim());
      }
    }
  }
  return values;
}

async function responseErrorReason(response, apiKey, requestBody) {
  let data = await readErrorBody(response);
  try {
    data = JSON.parse(data);
  } catch {
    // Non-JSON error responses are plain text.
  }
  let reason = typeof data === 'string' ? data : structuredErrorReason(data);
  if (!reason) return '';
  // Header dumps can span lines and include arbitrary header names.
  const headerDump = reason.search(/\bheaders?["']?[ \t]*[:=]/i);
  if (headerDump !== -1) reason = `${reason.slice(0, headerDump)} [redacted]`;
  const credentialLine = /\b(?:authorization|proxy-authorization|cookies?|[\w-]{0,64}(?:password|api[_-]?key|secret|token))["']?[ \t]*[:=]([^\r\n]*)/gi;
  for (const match of reason.matchAll(credentialLine)) {
    const end = match.index + match[0].length;
    const following = reason.slice(end, end + 3);
    if (!match[1].trim() || /^(?:\r\n|\r|\n)[ \t]/.test(following)) return '';
  }
  reason = reason.replace(credentialLine, '[redacted]');
  const secrets = sensitiveToolHeaderValues(requestBody?.agent);
  secrets.add(apiKey.trim());
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) reason = reason.replaceAll(value, '[redacted]');
  return reason
    .replace(/\b(?:Bearer|Token)[ \t]+[^\s'",;}]+/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

function withErrorContext(error, message) {
  const separator = /[.!?]$/.test(error.message) ? ' ' : '. ';
  return Object.assign(new Error(`${error.message}${separator}${message}`, { cause: error }), { status: error.status });
}

export function miaClient(apiKey, fetchImpl = fetch) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  async function request(method, body) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method,
        headers: { Authorization: `Token ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      });
    } catch {
      throw new Error(`MeetStream ${method} request failed.`);
    }
    if (!response.ok) {
      const reason = await responseErrorReason(response, apiKey, body);
      const error = new Error(`MeetStream ${method} failed (HTTP ${response.status})${reason ? `: ${reason}` : '.'}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function list() {
    const response = await request('GET');
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data?.agent_configs)) throw new Error('MeetStream returned an invalid agent list.');
    return data.agent_configs;
  }

  return {
    list,
    async get(id) {
      const config = (await list()).find(agent => agent?.AgentConfigID === id);
      if (!config) throw new Error('AgentConfigID was not found.');
      if (!config.Agent || typeof config.Agent !== 'object' || Array.isArray(config.Agent)) {
        throw new Error('The stored Agent section is invalid.');
      }
      return config;
    },
    async create(body) {
      let response;
      try {
        response = await request('POST', body);
      } catch (error) {
        if (error.status === undefined || (error.status >= 500 && error.status <= 599)) {
          // The service may have created the agent even when the response failed.
          throw withErrorContext(error, `Check the dashboard for an agent named ${body.agent_name} before retrying.`);
        }
        throw error;
      }
      const data = await response.json().catch(() => null);
      if (typeof data?.agent_config_id !== 'string' || !/^[a-z0-9_-]+$/i.test(data.agent_config_id)) {
        throw new Error('MeetStream accepted the create request but returned no valid new agent ID. Check the dashboard before retrying.');
      }
      return data.agent_config_id;
    },
    async put(id, agent, model) {
      await request('PUT', { agent_config_id: id, agent, ...(model === undefined ? {} : { model }) });
    }
  };
}

// MeetStream rejects playbook descriptions over 500 characters. Count code points, as the server does.
export const descriptionLimit = 500;
export const descriptionTooLong = 'Description is too long: MeetStream accepts up to 500 characters.';
export const descriptionLength = value => [...String(value ?? '')].length;

function assertDescriptionFits(description) {
  if (descriptionLength(description) > descriptionLimit) throw new Error(descriptionTooLong);
}

// Fit a drafted description into the limit, cutting at a word boundary and ending with an ellipsis.
export function fitDescription(value) {
  const characters = [...String(value ?? '')];
  if (characters.length <= descriptionLimit) return characters.join('');
  const cut = characters.slice(0, descriptionLimit - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const trimName = value => value.replace(/^[-_]+|[-_]+$/g, '');

// Mia types `run <name>` in chat, so names are 1–40 lowercase letters, digits, - or _.
export function formatPlaybookName(value) {
  const name = trimName(String(value ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-'));
  return trimName(name.slice(0, 40)) || 'playbook';
}

// The first free name: the name itself, then name-2, name-3, and so on.
export function availablePlaybookName(name, taken) {
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? '' : `-${number}`;
    const candidate = (number === 1 ? name : trimName(name.slice(0, 40 - suffix.length))) + suffix;
    if (!taken.includes(candidate)) return candidate;
  }
}

const hasLogins = (agent, names) => names.every(name => agent?.logins?.some?.(login => login?.name === name));

// MeetStream masks stored credentials on GET and rejects those placeholders on POST.
// An empty headers object or list is omitted rather than sent.
function copyToolForCreate(tool, fallbackName, missingToolHeaders) {
  const { headers: _, ...withoutHeaders } = isRecord(tool) ? tool : {};
  if (Array.isArray(tool?.headers) && !tool.headers.length) return withoutHeaders;
  if (!isRecord(tool?.headers)) return tool;
  const omitted = [];
  const headers = Object.fromEntries(Object.entries(tool.headers).filter(([name, value]) => {
    if (!maskedHeader(value)) return true;
    omitted.push(name);
    return false;
  }));
  if (omitted.length) {
    const toolName = typeof tool.name === 'string' && tool.name.trim();
    missingToolHeaders.push({ tool: toolName || fallbackName, headers: omitted });
  }
  return Object.keys(headers).length ? { ...tool, headers } : withoutHeaders;
}

export function toolCredentialsWarning(missingToolHeaders = [], { created = false } = {}) {
  if (!missingToolHeaders.length) return '';
  const tools = missingToolHeaders.map(({ tool, headers }) => `${tool} (${headers.join(', ')})`);
  return `These tools ${created ? 'were' : 'will be'} created without their saved credentials; re-enter them in the dashboard: ${tools.join(', ')}.`;
}

// Add a new login's metadata unless the agent already has one with that name.
// True only when the write adds this login; a name already on the agent keeps that login and its saved password.
export const createsLogin = (agent, newLogin) => Boolean(newLogin) &&
  !(Array.isArray(agent?.logins) ? agent.logins : []).some(login => login?.name === newLogin.name);

function withLogin(agent, newLogin) {
  const logins = Array.isArray(agent.logins) ? agent.logins : [];
  if (!newLogin || logins.some(login => login?.name === newLogin.name)) return agent;
  return { ...agent, logins: [...logins, loginMetadata(newLogin)] };
}

export async function createAgentWithPlaybook(playbook, { templateId, name = playbook?.name, api, confirm, newLogin }) {
  validatePlaybook(playbook);
  assertDescriptionFits(playbook.description);
  validateId(templateId);
  const agentName = typeof name === 'string' && name.trim();
  if (!agentName) throw new Error('Enter a name for the new agent.');

  const template = await api.get(templateId);
  const { Mode, Model, Voice, Transcriber, WakeWord } = template;
  if (!['pipeline', 'realtime'].includes(Mode) || !Model || typeof Model !== 'object' || Array.isArray(Model)) {
    throw new Error('The template is missing a valid mode or model.');
  }
  const inheritedSetup = hasOldPromptBlock(template);
  const model = { ...Model };
  if (inheritedSetup) model.system_prompt = withoutOldBlocks(Model.system_prompt);
  // MeetStream selects the model for xAI realtime agents.
  if (Mode === 'realtime' && model.provider === 'xai') delete model.model;
  const agent = { ...template.Agent, playbooks: [playbook] };
  const missingToolHeaders = [];
  if (Array.isArray(agent.custom_functions)) {
    agent.custom_functions = agent.custom_functions.map((tool, index) =>
      copyToolForCreate(tool, `Custom function ${index + 1}`, missingToolHeaders));
  }
  if (Array.isArray(agent.mcp_servers)) {
    agent.mcp_servers = agent.mcp_servers.map((server, index) =>
      copyToolForCreate(server, `MCP server ${index + 1}`, missingToolHeaders));
  } else if (isRecord(agent.mcp_servers)) {
    agent.mcp_servers = Object.fromEntries(Object.entries(agent.mcp_servers)
      .map(([name, server]) => [name, copyToolForCreate(server, name, missingToolHeaders)]));
  }
  // Copy only the referenced logins' metadata. Saved passwords are matched by login name.
  const names = referencedLogins(playbook);
  const addedLogin = createsLogin(template.Agent, newLogin) && names.includes(newLogin.name);
  const available = withLogin(template.Agent, newLogin).logins ?? [];
  const logins = names.map(login => available.find(entry => entry?.name === login)).filter(Boolean).map(loginMetadata);
  if (logins.length !== names.length) throw new Error('A referenced login is missing. Choose New login or a login on the template agent.');
  if (logins.length) agent.logins = logins;
  else delete agent.logins;
  const tools = Array.isArray(template.Agent.tools) ? template.Agent.tools : [];
  agent.tools = [...new Set([...tools, 'screen'])];
  const credentialNotice = missingToolHeaders.length ? { missingToolHeaders } : {};
  if (!await confirm({ template, name: agentName, createsLogin: addedLogin, ...credentialNotice })) {
    throw new Error('Save cancelled.');
  }

  // Voice, transcriber and wake word are documented as pipeline-only sections.
  const pipeline = Mode === 'pipeline';
  const id = await api.create({
    agent_name: agentName, mode: Mode, model,
    ...(Voice == null || !pipeline ? {} : { voice: Voice }),
    ...(Transcriber == null || !pipeline ? {} : { transcriber: Transcriber }),
    ...(WakeWord == null || !pipeline ? {} : { wake_word: WakeWord }),
    agent
  });
  let created;
  try {
    if (id !== templateId) created = await api.get(id);
  } catch {
    // A missing result or unsuccessful read does not verify a create request.
  }
  const saved = created?.Agent;
  if (saved?.playbooks?.length !== 1 || !verifySave({}, saved, playbook) || !hasLogins(saved, names) ||
      !Array.isArray(saved.tools) || !saved.tools.includes('screen') || hasOldPromptBlock(created) ||
      (inheritedSetup && !isRecord(created.Model))) {
    throw new Error(`The new agent could not be verified. Check the dashboard for agent ID ${id} before retrying.`);
  }
  return { id, name: agentName, logins: names, createdLogin: addedLogin, ...credentialNotice };
}

const prefix = id => `agent-backup:${id}:`;

async function listBackups(storage, id) {
  const entries = await storage.get(null);
  return Object.keys(entries).filter(key => key.startsWith(prefix(id)))
    .sort().reverse().map(key => ({ key, backup: entries[key] }));
}

async function keepBackup(storage, before, now) {
  const key = `${prefix(before.AgentConfigID)}${now().toISOString()}:${crypto.randomUUID()}`;
  const old = await listBackups(storage, before.AgentConfigID);
  await storage.set({ [key]: before });
  const expired = old.slice(4).map(entry => entry.key);
  if (expired.length) await storage.remove(expired);
  return key;
}

async function assertUnchanged(api, config) {
  const current = await api.get(config.AgentConfigID);
  if (typeof config.UpdatedAt !== 'string' || !config.UpdatedAt || current.UpdatedAt !== config.UpdatedAt) {
    throw new Error('The agent changed during confirmation. Refresh and try again.');
  }
  return current;
}

const myBrowserBlock = /^\[browser-playbook-recorder:my-browser\]\r?\n[\s\S]*?^\[\/browser-playbook-recorder:my-browser\](?=\r?$)/m;
// Old versions also wrote pacing and recovery blocks. Neither worked in MIA's browser, so writes now remove them.
const retiredBlocks = [
  /^\[browser-playbook-recorder:pacing\]\r?\n[\s\S]*?^\[\/browser-playbook-recorder:pacing\](?=\r?$)/m,
  /^\[browser-playbook-recorder:recovery\]\r?\n[\s\S]*?^\[\/browser-playbook-recorder:recovery\](?=\r?$)/m
];
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const promptOf = config => typeof config?.Model?.system_prompt === 'string' ? config.Model.system_prompt : '';

// Old versions wrote this block for running playbooks in the presenter's browser. Saves now remove it.

export function hasMyBrowserBlock(config) {
  return myBrowserBlock.test(promptOf(config));
}

export const hasRetiredPromptLines = config => retiredBlocks.some(block => block.test(promptOf(config)));
const hasOldPromptBlock = config => hasMyBrowserBlock(config) || hasRetiredPromptLines(config);

// Removes every copy of the block, each with one of the blank-line separators around it.
function removeBlock(prompt, block) {
  for (let existing = block.exec(prompt); existing; existing = block.exec(prompt)) {
    const before = prompt.slice(0, existing.index);
    const after = prompt.slice(existing.index + existing[0].length);
    const separator = /^(?:\r?\n){2}/;
    prompt = after && !separator.test(after) ? before + after
      : before.replace(/(?:\r?\n){2}$/, '') + (before ? after : after.replace(separator, ''));
  }
  return prompt;
}

// Removes the old My Browser, pacing and recovery blocks; any other part of the prompt is left byte for byte.
export const withoutOldBlocks = prompt => [myBrowserBlock, ...retiredBlocks].reduce(removeBlock, prompt ?? '');

function comparableValue(data) {
  return JSON.stringify(data, (_key, value) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

function comparableConfig({ UpdatedAt, ...config }) {
  return comparableValue(config);
}

function assertKnownWriteState(saved, before, agent, model, action) {
  const knownAgent = [before.Agent, agent].some(section => comparableValue(section) === comparableValue(saved.Agent));
  const knownModel = [before.Model, model ?? before.Model]
    .some(section => comparableValue(section) === comparableValue(saved.Model));
  const otherSections = comparableConfig({ ...saved, Agent: before.Agent, Model: before.Model });
  if (!knownAgent || !knownModel || otherSections !== comparableConfig(before)) {
    throw new Error(`${action} verification failed. The agent has changes outside this ${action.toLowerCase()}. The local backup is still available.`);
  }
}

function toolCredentialBindings(agent) {
  const bindings = new Map();
  for (const [section, label] of [['custom_functions', 'Custom function'], ['mcp_servers', 'MCP server']]) {
    const tools = agent[section];
    if (!Array.isArray(tools) && !isRecord(tools)) continue;
    for (const [key, tool] of Object.entries(tools)) {
      if (!isRecord(tool?.headers)) continue;
      const headers = Object.fromEntries(Object.entries(tool.headers)
        .filter(([name, value]) => maskedHeader(value) || sensitiveHeader(name)));
      if (!Object.keys(headers).length) continue;
      const name = tool.name || (Array.isArray(tools) ? `${label} ${Number(key) + 1}` : key);
      const binding = JSON.stringify([section, key, tool.name, tool.url]);
      bindings.set(binding, { name, headers: comparableValue(headers) });
    }
  }
  return bindings;
}

// A PUT reuses a mask only for its current tool and destination. Omitting the tools or headers removes them.
function assertToolCredentialsUnchanged(agent, current) {
  const outgoing = toolCredentialBindings(agent);
  const existing = toolCredentialBindings(current);
  const changed = new Set();
  for (const key of new Set([...outgoing.keys(), ...existing.keys()])) {
    if (outgoing.get(key)?.headers !== existing.get(key)?.headers) {
      changed.add((outgoing.get(key) ?? existing.get(key)).name);
    }
  }
  if (changed.size) {
    throw new Error(`Cannot update the agent without changing saved tool credentials for ${[...changed].join(', ')}. Check these tools in the dashboard.`);
  }
}

// Removes the old My Browser block and keeps chat input on, as MIA's browser setup always did.
export async function removeMyBrowserSetup({ id, api, storage, confirm, now }) {
  return updateAgentPrompt({ id, api, storage, confirm, now, label: 'setup', change: before => ({
    model: { ...before.Model, system_prompt: withoutOldBlocks(before.Model.system_prompt) },
    agent: { ...before.Agent, chat_input: true },
    info: { removesRetiredLines: hasRetiredPromptLines(before) }
  }) });
}

// Writes a prompt or setup change with a local backup, then verifies it, restoring the backup on a mismatch.
async function updateAgentPrompt({ id, api, storage, confirm, now = () => new Date(), label, change }) {
  validateId(id);
  const before = await api.get(id);
  if (!isRecord(before.Model) || (before.Model.system_prompt != null && typeof before.Model.system_prompt !== 'string')) {
    throw new Error('The stored Model section is invalid.');
  }
  const { model, agent: changed, info } = change(before);
  const agent = cleanAgentPlaybooks(changed);
  // Rollback writes the cleaned form too: MeetStream rejects the old delay keys.
  const restoreTo = { ...before, Agent: cleanAgentPlaybooks(before.Agent) };
  const Label = label[0].toUpperCase() + label.slice(1);
  if (!await confirm({ config: before, ...info })) throw new Error(`${Label} cancelled.`);
  await keepBackup(storage, before, now);
  assertToolCredentialsUnchanged(agent, (await assertUnchanged(api, before)).Agent);
  try {
    await api.put(id, agent, model);
  } catch {
    // A failed response can arrive after the service applied all or part of the write.
  }

  const saved = await api.get(id).catch(() => api.get(id)).catch(() => null);
  if (saved && comparableConfig(saved) === comparableConfig({ ...before, Agent: agent, Model: model })) return saved;
  if (!saved) {
    throw new Error(`Agent ${label} verification failed. The current state could not be checked before rollback. The local backup is still available.`);
  }
  const latest = await assertUnchanged(api, saved);
  assertToolCredentialsUnchanged(before.Agent, latest.Agent);
  assertKnownWriteState(latest, before, agent, model, Label);
  try {
    await api.put(id, restoreTo.Agent, before.Model);
    if (comparableConfig(await api.get(id)) !== comparableConfig(restoreTo)) throw new Error('Restore verification failed.');
  } catch {
    throw new Error(`Agent ${label} verification failed and the restore could not be verified. The local backup is still available.`);
  }
  throw new Error(`Agent ${label} verification failed. The Model and Agent sections were restored from backup.`);
}

export async function savePlaybook(playbook, { id, api, storage, confirm, newLogin, replace = false, now = () => new Date() }) {
  validatePlaybook(playbook);
  assertDescriptionFits(playbook.description);
  validateId(id);
  const before = await api.get(id);
  const replacing = replace && Array.isArray(before.Agent?.playbooks) && before.Agent.playbooks.some(item => item?.name === playbook.name);
  const addedLogin = createsLogin(before.Agent, newLogin);
  const agent = mergePlaybook(withLogin(before.Agent, newLogin), playbook, { replace });
  const keptLogins = (agent.logins ?? []).map(login => login?.name);
  const model = hasOldPromptBlock(before)
    ? { ...before.Model, system_prompt: withoutOldBlocks(before.Model.system_prompt) } : undefined;
  if (!await confirm({ config: before, before: agent.playbooks.length - (replacing ? 0 : 1), after: agent.playbooks.length,
    removesMyBrowserPrompt: hasMyBrowserBlock(before), removesRetiredLines: hasRetiredPromptLines(before),
    replacing: replacing ? playbook.name : undefined, createsLogin: addedLogin })) {
    throw new Error('Save cancelled.');
  }
  const backupKey = await keepBackup(storage, before, now);
  assertToolCredentialsUnchanged(agent, (await assertUnchanged(api, before)).Agent);
  let putError;
  try {
    await api.put(id, agent, model);
  } catch (error) {
    // A failed response can arrive after the service applied all or part of the write.
    putError = error;
  }

  const saved = await api.get(id).catch(() => null);
  if (saved && verifySave(before.Agent, saved.Agent, playbook) && hasLogins(saved.Agent, keptLogins) &&
      (!model || !hasOldPromptBlock(saved))) return { backupKey, createdLogin: addedLogin };
  if (saved && comparableConfig(saved) === comparableConfig(before)) {
    throw putError ?? new Error('Save verification failed. The previous configuration is still in place. The local backup is still available.');
  }
  try {
    if (!saved) {
      throw new Error('Save verification failed. The current state could not be checked before rollback. The local backup is still available.');
    }
    assertToolCredentialsUnchanged(before.Agent, saved.Agent);
    assertKnownWriteState(saved, before, agent, model, 'Save');
    // The write API is unconditional. Recheck the version and contents before compensating.
    const current = await assertUnchanged(api, saved).catch(() => null);
    if (current) assertToolCredentialsUnchanged(before.Agent, current.Agent);
    if (!current || comparableConfig(current) !== comparableConfig(saved)) {
      throw new Error('Save verification failed. The agent version could not be confirmed before rollback. The local backup is still available.');
    }
    // Rollback writes the cleaned form: MeetStream rejects the old delay keys.
    const restoreAgent = cleanAgentPlaybooks(before.Agent);
    try {
      await api.put(id, restoreAgent, model ? before.Model : undefined);
    } catch {
      // Verify the rollback even if its response was lost.
    }
    const restored = await api.get(id).catch(() => null);
    if (!restored || comparableValue(restored.Agent) !== comparableValue(restoreAgent) ||
        (model && comparableValue(restored.Model) !== comparableValue(before.Model))) {
      throw new Error('Save verification failed and the restore could not be verified. The local backup is still available.');
    }
    throw new Error('Save verification failed. The agent was restored from backup.');
  } catch (error) {
    throw putError ? withErrorContext(putError, error.message) : error;
  }
}

export async function restoreLastBackup({ id, api, storage, confirm }) {
  validateId(id);
  const [latest] = await listBackups(storage, id);
  const backup = latest?.backup;
  if (backup?.AgentConfigID !== id || !backup.Agent || typeof backup.Agent !== 'object' || Array.isArray(backup.Agent)) {
    throw new Error('No valid local backup is available for this agent.');
  }
  const current = await api.get(id);
  assertToolCredentialsUnchanged(backup.Agent, current.Agent);
  const expectedModel = isRecord(backup.Model) ? backup.Model : current.Model;
  const model = comparableValue(expectedModel) !== comparableValue(current.Model) ? expectedModel : undefined;
  if (!await confirm({ config: current, before: current.Agent.playbooks?.length ?? 0,
    after: backup.Agent.playbooks?.length ?? 0, restoresModel: model !== undefined })) throw new Error('Restore cancelled.');
  assertToolCredentialsUnchanged(backup.Agent, (await assertUnchanged(api, current)).Agent);
  // Backups from before MeetStream rejected the old delay keys are restored without them.
  const agent = cleanAgentPlaybooks(backup.Agent);
  try {
    await api.put(id, agent, model);
  } catch {
    // The read-back determines whether the backup took effect.
  }
  const saved = await api.get(id).catch(() => null);
  if (!saved || comparableValue(saved.Agent) !== comparableValue(agent) ||
      comparableValue(saved.Model) !== comparableValue(expectedModel)) {
    throw new Error('Restore verification failed. The local backup is still available.');
  }
}

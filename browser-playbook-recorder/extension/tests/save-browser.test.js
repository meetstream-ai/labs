import assert from 'node:assert/strict';
import test from 'node:test';
import { availablePlaybookName, createAgentWithPlaybook, descriptionLimit, descriptionTooLong, fitDescription, formatPlaybookName, hasMyBrowserBlock, hasRetiredPromptLines, miaClient, removeMyBrowserSetup, restoreLastBackup,
  savePlaybook, toolCredentialsWarning } from '../lib/save-browser.js';

test('the validator still accepts Say steps that agents already have', async () => {
  const { validatePlaybook } = await import('../core/playbook.js');
  assert.doesNotThrow(() => validatePlaybook({ name: 'with-say', description: '', steps: [{ type: 'say', text: 'Hello' }] }));
});

const existing = { name: 'existing', description: '', steps: [{ type: 'say', text: 'Earlier playbook' }] };
const added = { name: 'new-playbook', description: '', steps: [{ type: 'say', text: 'New playbook' }] };
const id = 'agent-001';
const managedPrompt = 'Keep this prompt.\n\n[browser-playbook-recorder:my-browser]\nRun existing.\n[/browser-playbook-recorder:my-browser]';

test('reports the first actionable MeetStream JSON error without reflecting validation inputs', async () => {
  const cases = [
    [{ detail: 'Invalid model', message: 'Fallback' }, 'Invalid model'],
    [{ message: 'Invalid voice' }, 'Invalid voice'],
    [{ error: 'Unsupported tool' }, 'Unsupported tool'],
    [{ agent_name: ['This field is required.'] }, 'This field is required.'],
    [{ input: 'synthetic-input', mode: 'Choose pipeline or realtime.' }, 'Choose pipeline or realtime.'],
    [{ detail: [{ msg: 'Invalid value', input: 'synthetic-password' }] }, 'Invalid value']
  ];
  for (const [body, expected] of cases) {
    const api = miaClient('test-key', async () => Response.json(body, { status: 400 }));
    await assert.rejects(api.create({}), { message: `MeetStream POST failed (HTTP 400): ${expected}` });
  }
});

test('reports plain-text errors with credentials redacted and the reason limited to 300 characters', async () => {
  const reason = 'Rejected test-key\nAuthorization: Token test-key\nContent-Type: application/json\n' + 'x'.repeat(300);
  const api = miaClient('test-key', async () => new Response(reason, { status: 400 }));
  const expected = 'Rejected [redacted] [redacted] Content-Type: application/json ' + 'x'.repeat(300);
  await assert.rejects(api.create({}), { message: `MeetStream POST failed (HTTP 400): ${expected.slice(0, 300)}` });
});

test('suppresses multiline header dumps and redacts reflected custom tool credentials in place', async () => {
  const fixture = 'synthetic-service-credential';
  const dump = `Invalid request\nheaders: {\n  "X-Service-Key": "${fixture}"\n}`;
  const api = miaClient('test-key', async () => new Response(dump, { status: 400 }));
  await assert.rejects(api.create({}), { message: 'MeetStream POST failed (HTTP 400): Invalid request [redacted]' });

  const reflected = miaClient('test-key', async () => Response.json({
    message: `Rejected ${fixture}; application/json expected for protocol version 1.`
  }, { status: 400 }));
  const agent = { mcp_servers: { fixture: { headers: { Authorization: fixture, Accept: 'application/json', 'X-Key-Version': '1' } } } };
  await assert.rejects(reflected.create({ agent }), {
    message: 'MeetStream POST failed (HTTP 400): Rejected [redacted]; application/json expected for protocol version 1.'
  });
});

test('keeps the status when the diagnostic body exceeds the read limit', async () => {
  const api = miaClient('test-key', async () => new Response('a-'.repeat(10000), { status: 400 }));
  await assert.rejects(api.create({}), { message: 'MeetStream POST failed (HTTP 400).' });
});

test('suppresses error reasons with credentials on continuation lines', async () => {
  for (const reason of ['Password:\r\nsynthetic-password', 'Authorization: Token\n synthetic-credential']) {
    const api = miaClient('test-key', async () => new Response(reason, { status: 400 }));
    await assert.rejects(api.create({}), { message: 'MeetStream POST failed (HTTP 400).' });
  }
});

test('keeps the status-only message when the MeetStream error body is empty or unreadable', async () => {
  for (const response of [new Response(null, { status: 400 }), Response.json({}, { status: 400 }),
    new Response(new ReadableStream({ start(controller) { controller.error(new Error()); } }), { status: 400 })]) {
    const api = miaClient('test-key', async () => response);
    await assert.rejects(api.create({}), { message: 'MeetStream POST failed (HTTP 400).' });
  }
});

function fakeStorage() {
  const values = {};
  return {
    values,
    async get() { return structuredClone(values); },
    async set(entries) { Object.assign(values, structuredClone(entries)); },
    async remove(keys) { for (const key of keys) delete values[key]; }
  };
}

function setup({ beforeGet, beforePut, afterPut, toolCredentials = false } = {}) {
  const config = { AgentConfigID: id, AgentName: 'Repeated name', UpdatedAt: 'initial',
    Model: { provider: 'fixture', system_prompt: 'Keep this system prompt.', options: { temperature: 0.1 } },
    Voice: { voice_id: 'fixture' }, Agent: {
    instructions: 'Keep this configuration.',
    logins: [{ name: 'saved-login', kind: 'password' }],
    playbooks: [existing]
  } };
  if (toolCredentials) {
    config.Agent.custom_functions = [{ name: 'lookup', url: 'https://example.com/lookup', headers: { Authorization: '****abcd' } }];
    config.Agent.mcp_servers = { reports: { url: 'https://example.com/mcp', headers: { 'X-Private': '****wxyz' } } };
  }
  const other = { ...structuredClone(config), AgentConfigID: 'agent-002' };
  const original = structuredClone(config);
  const storage = fakeStorage();
  const puts = [];
  const payloads = [];
  const fetch = async (url, options) => {
    assert.equal(url, 'https://api.meetstream.ai/api/v1/mia');
    assert.equal(options.headers.Authorization, 'Token test-key');
    if (options.method === 'GET') {
      beforeGet?.(puts.length);
      return Response.json({ agent_configs: [other, config] });
    }
    assert.equal(options.method, 'PUT');
    const data = JSON.parse(options.body);
    assert.equal(data.agent_config_id, id);
    payloads.push(structuredClone(data));
    puts.push(structuredClone(data.agent));
    const rejection = beforePut?.(puts.length);
    if (rejection) return rejection;
    config.Agent = data.agent;
    if (data.model) config.Model = data.model;
    config.UpdatedAt = `version-${puts.length}`;
    afterPut?.(config, puts.length);
    return new Response(null, { status: 200 });
  };
  const api = miaClient('test-key', fetch);
  const args = { id, api, storage, confirm: async () => true };
  return { config, original, other, puts, payloads, storage, args };
}

test('backs up only after confirmation and preserves existing playbooks and full Agent data', async () => {
  const { config, original, other, puts, payloads, storage, args } = setup();
  const earlier = { ...original, UpdatedAt: 'earlier' };
  const earlierKey = `agent-backup:${id}:2025-12-31T00:00:00.000Z:fixture`;
  await storage.set({ [earlierKey]: earlier });
  await assert.rejects(savePlaybook(added, { ...args, confirm: () => false }), /Save cancelled/);
  assert.deepEqual(storage.values, { [earlierKey]: earlier });
  const { backupKey: key } = await savePlaybook(added, { ...args, confirm: async info => {
    assert.equal(info.config.AgentConfigID, id);
    assert.equal(info.removesMyBrowserPrompt, false);
    assert.deepEqual([info.before, info.after], [1, 2]);
    assert.deepEqual(storage.values, { [earlierKey]: earlier });
    assert.equal(puts.length, 0);
    return true;
  } });
  assert.match(key, /^agent-backup:agent-001:\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(storage.values, { [earlierKey]: earlier, [key]: original });
  assert.deepEqual(config.Agent, { ...original.Agent, playbooks: [existing, added] });
  assert.deepEqual(other.Agent, original.Agent);
  assert.equal(puts.length, 1);
  assert.deepEqual(payloads, [{ agent_config_id: id, agent: config.Agent }]);
});

test('removes the old my-browser block when a playbook is saved to that agent', async () => {
  const { config, original, payloads, args } = setup();
  config.Model.system_prompt = managedPrompt;
  await savePlaybook(added, { ...args, confirm(info) {
    assert.equal(info.removesMyBrowserPrompt, true);
    assert.equal(info.removesRetiredLines, false);
    return true;
  } });
  assert.equal(hasMyBrowserBlock(config), false);
  assert.deepEqual(payloads, [{
    agent_config_id: id, agent: { ...original.Agent, playbooks: [existing, added] },
    model: { ...original.Model, system_prompt: 'Keep this prompt.' }
  }]);
});

test('rolls back both sections if the saved prompt still has the my-browser block', async () => {
  const { config, original, payloads, args } = setup({ toolCredentials: true,
    afterPut(current, count) { if (count === 1) current.Model.system_prompt = managedPrompt; }
  });
  config.Model.system_prompt = managedPrompt;
  const before = structuredClone(config);
  await assert.rejects(savePlaybook(added, args), /restored from backup/);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0].agent.custom_functions, original.Agent.custom_functions);
  assert.deepEqual(payloads[0].agent.mcp_servers, original.Agent.mcp_servers);
  assert.deepEqual(payloads[1], { agent_config_id: id, agent: before.Agent, model: before.Model });
  assert.deepEqual(config.Agent, before.Agent);
  assert.deepEqual(config.Model, before.Model);
});

test('accepts a save PUT that applied before the request failed', async () => {
  const { config, payloads, storage, args } = setup({
    afterPut() { throw new Error('Connection closed after write'); }
  });
  const { backupKey: key } = await savePlaybook(added, args);
  assert.deepEqual(config.Agent.playbooks, [existing, added]);
  assert.equal(payloads.length, 1);
  assert.deepEqual(storage.values[key].Agent.playbooks, [existing]);
});

test('reports the sanitized PUT error and skips rollback when the configuration is unchanged', async () => {
  const { config, original, payloads, args, storage } = setup({
    beforePut(count) {
      if (count === 1) return Response.json({ detail: 'Agent validation failed for test-key' }, { status: 400 });
    }
  });
  await assert.rejects(savePlaybook(added, args), {
    message: 'MeetStream PUT failed (HTTP 400): Agent validation failed for [redacted]', status: 400
  });
  assert.equal(payloads.length, 1);
  assert.deepEqual(config, original);
  assert.deepEqual(Object.values(storage.values), [original]);
});

test('keeps the PUT failure when verification cannot read the current configuration', async () => {
  const { payloads, args } = setup({
    beforePut() { return new Response(null, { status: 500 }); },
    beforeGet(count) { if (count) throw new Error('Read failed'); }
  });
  await assert.rejects(savePlaybook(added, args), /MeetStream PUT failed \(HTTP 500\).*current state could not be checked/);
  assert.equal(payloads.length, 1);
});

test('skips rollback when an acknowledged PUT changed only the version timestamp', async () => {
  const { config, original, payloads, args } = setup({ afterPut(current) {
    current.Agent = structuredClone(original.Agent);
  } });
  await assert.rejects(savePlaybook(added, args), /previous configuration is still in place/);
  assert.equal(payloads.length, 1);
  assert.notEqual(config.UpdatedAt, original.UpdatedAt);
});

test('rolls back attributable partial changes while retaining the original PUT failure', async () => {
  const { config, payloads, args } = setup({ afterPut(current, count) {
    if (count === 1) {
      current.Model.system_prompt = managedPrompt;
      throw new Error('Connection closed during write');
    }
  } });
  config.Model.system_prompt = managedPrompt;
  const before = structuredClone(config);
  await assert.rejects(savePlaybook(added, args), /MeetStream PUT request failed\..*restored from backup/);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[1], { agent_config_id: id, agent: before.Agent, model: before.Model });
  assert.deepEqual(config.Agent, before.Agent);
  assert.deepEqual(config.Model, before.Model);
});

test('leaves a concurrent dashboard edit intact after a failed save PUT', async () => {
  const { config, original, payloads, args, storage } = setup({
    beforePut() {
      config.Agent.instructions = 'Concurrent dashboard edit';
      config.UpdatedAt = 'another-editor';
      throw new Error('Connection closed before write');
    }
  });
  await assert.rejects(savePlaybook(added, args), /changes outside this save/);
  assert.equal(payloads.length, 1);
  assert.deepEqual(config.Agent, { ...original.Agent, instructions: 'Concurrent dashboard edit' });
  assert.deepEqual(Object.values(storage.values), [original]);
});

test('leaves edits with the same timestamp intact when they arrive before rollback', async () => {
  let readsAfterPut = 0;
  const { config, payloads, args } = setup({
    afterPut(current, count) { if (count === 1) current.Model.system_prompt = managedPrompt; },
    beforeGet(count) { if (count === 1 && ++readsAfterPut === 2) config.Agent.instructions = 'Concurrent edit'; }
  });
  config.Model.system_prompt = managedPrompt;
  await assert.rejects(savePlaybook(added, args), /version could not be confirmed before rollback/);
  assert.equal(payloads.length, 1);
  assert.equal(config.Agent.instructions, 'Concurrent edit');
});

test('leaves a newer dashboard Model intact after an acknowledged save PUT', async () => {
  // The dashboard edit keeps the old block, so the save cannot be verified.
  const dashboardPrompt = `New dashboard prompt.\n\n${managedPrompt}`;
  const { config, payloads, args, storage } = setup({
    afterPut(current) {
      current.Model.system_prompt = dashboardPrompt;
      current.UpdatedAt = 'dashboard-editor';
    }
  });
  config.Model.system_prompt = managedPrompt;
  const before = structuredClone(config);
  await assert.rejects(savePlaybook(added, args), /changes outside this save/);
  assert.equal(payloads.length, 1);
  assert.equal(config.Model.system_prompt, dashboardPrompt);
  assert.deepEqual(config.Agent.playbooks, [existing, added]);
  assert.deepEqual(Object.values(storage.values), [before]);
});

test('reports an unverified rollback when the acknowledged PUT does not restore the Model', async () => {
  const { config, payloads, args, storage } = setup({
    afterPut(current, count) {
      current.Model.system_prompt = count === 1 ? managedPrompt : 'Prompt differs after rollback.';
    }
  });
  config.Model.system_prompt = managedPrompt;
  const before = structuredClone(config);
  await assert.rejects(savePlaybook(added, args), /restore could not be verified/);
  assert.deepEqual(payloads[1], { agent_config_id: id, agent: before.Agent, model: before.Model });
  assert.deepEqual(Object.values(storage.values), [before]);
});

test('aborts on UpdatedAt changes after confirmation and retains the backup', async () => {
  const { config, original, puts, storage, args } = setup();
  await assert.rejects(savePlaybook(added, { ...args, confirm: async () => {
    config.UpdatedAt = 'another-editor';
    return true;
  } }), /agent changed/);
  assert.equal(puts.length, 0);
  assert.deepEqual(Object.values(storage.values), [original]);
});

test('retains the full backup without overriding an ambiguous playbook deletion', async () => {
  const { config, original, puts, storage, args } = setup({ afterPut(config, count) {
    if (count === 1) config.Agent.playbooks.shift();
  } });
  await assert.rejects(savePlaybook(added, args), /changes outside this save/);
  assert.equal(puts.length, 1);
  assert.deepEqual(config.Agent, { ...original.Agent, playbooks: [added] });
  assert.deepEqual(Object.values(storage.values), [original]);
});

test('keeps five latest backups per agent and restores the latest by ID', async () => {
  const { config, original, other, puts, storage, args } = setup();
  await storage.set({ 'agent-backup:agent-002:earlier': other });
  let latest;
  for (let second = 0; second < 7; second++) {
    ({ backupKey: latest } = await savePlaybook({ ...added, name: `playbook-${second}` }, {
      ...args, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, second))
    }));
  }
  assert.equal(Object.keys(storage.values).filter(key => key.startsWith(`agent-backup:${id}:`)).length, 5);
  assert.deepEqual(storage.values['agent-backup:agent-002:earlier'], other);
  assert.deepEqual(storage.values[latest].Agent.playbooks[0], original.Agent.playbooks[0]);
  await restoreLastBackup({ ...args, confirm: async info => {
    assert.deepEqual([info.before, info.after], [8, 7]);
    return true;
  } });
  assert.deepEqual(puts.at(-1), storage.values[latest].Agent);
  assert.deepEqual(config.Agent, storage.values[latest].Agent);
});

test('rejects duplicate names, full agents, missing logins, and cancellation before a PUT', async () => {
  const { config, puts, args } = setup();
  const unexpectedConfirm = () => assert.fail('confirmation called on invalid playbook');
  await assert.rejects(savePlaybook(existing, { ...args, confirm: unexpectedConfirm }), /already exists/);
  await assert.rejects(savePlaybook({ ...added, steps: [{ type: 'login', name: 'unknown' }] },
    { ...args, confirm: unexpectedConfirm }), /login is missing/);
  await assert.rejects(savePlaybook(added, { ...args, confirm: () => false }), /cancelled/);
  config.Agent.playbooks = Array.from({ length: 20 }, (_, index) => ({ ...existing, name: `pb-${index}` }));
  await assert.rejects(savePlaybook(added, { ...args, confirm: unexpectedConfirm }), /at least 20 playbooks/);
  assert.equal(puts.length, 0);
});

function setupCreate({ alterCreated, rejectBody, responseId = 'new-agent' } = {}) {
  const template = { AgentConfigID: id, AgentName: 'Template', UserID: 'owner', UpdatedAt: 'initial',
    Mode: 'pipeline', Model: { provider: 'openai', model: 'fixture' }, Voice: { voice_id: 'fixture' },
    Transcriber: { provider: 'deepgram' }, WakeWord: { enabled: false }, Avatar: { enabled: true },
    Agent: { instructions: 'Keep these settings', tools: ['current_time'], playbooks: [existing],
      logins: [{ name: 'saved-login', kind: 'password' }] } };
  const calls = [];
  let created;
  const api = miaClient('test-key', async (url, request) => {
    assert.equal(url, 'https://api.meetstream.ai/api/v1/mia');
    calls.push(request.method);
    if (request.method === 'GET') return Response.json({ agent_configs: [template, ...(created ? [created] : [])] });
    assert.equal(request.method, 'POST', 'Creating an agent must never write to another agent');
    const body = JSON.parse(request.body);
    if (rejectBody?.(body)) return Response.json({ message: 'Create request contains a masked header.' }, { status: 400 });
    created = { AgentConfigID: 'new-agent', AgentName: body.agent_name,
      Agent: structuredClone(body.agent), Model: structuredClone(body.model) };
    alterCreated?.(created);
    calls.push(body);
    return Response.json({ agent_config_id: responseId });
  });
  return { template, calls, args: { templateId: id, api, confirm: () => true } };
}

test('creates a new agent from selected settings and verifies the new ID', async () => {
  const { template, calls, args } = setupCreate();
  const original = structuredClone(template);
  const playbook = { ...added, steps: [{ type: 'login', name: 'saved-login' }, ...added.steps,
    { type: 'login', name: 'saved-login' }] };
  const result = await createAgentWithPlaybook(playbook, { ...args, name: ' Renamed agent ', confirm: info => {
    assert.deepEqual(calls, ['GET']);
    assert.equal(info.name, 'Renamed agent');
    assert.equal(info.template.AgentConfigID, id);
    return true;
  } });
  assert.deepEqual(calls, ['GET', 'POST', {
    agent_name: 'Renamed agent', mode: 'pipeline', model: template.Model, voice: template.Voice,
    transcriber: template.Transcriber, wake_word: template.WakeWord,
    agent: { instructions: 'Keep these settings', tools: ['current_time', 'screen'], playbooks: [playbook],
      logins: [{ name: 'saved-login', kind: 'password' }] }
  }, 'GET']);
  assert.deepEqual(result, { id: 'new-agent', name: 'Renamed agent', logins: ['saved-login'], createdLogin: false });
  assert.deepEqual(template, original);
});

test('defaults the agent name to the playbook name and preserves a single screen tool', async () => {
  const { template, calls, args } = setupCreate();
  template.Mode = 'realtime';
  template.Voice = template.Transcriber = template.WakeWord = null;
  template.Agent.tools = ['screen', 'current_time'];
  const result = await createAgentWithPlaybook(added, args);
  assert.equal(result.name, added.name);
  assert.deepEqual(result.logins, []);
  assert.deepEqual(calls[2], { agent_name: added.name, mode: 'realtime', model: template.Model,
    agent: { instructions: 'Keep these settings', tools: ['screen', 'current_time'], playbooks: [added] } });
});

test('warns at confirmation and after saving when tool headers are masked', async () => {
  const { template, calls, args } = setupCreate({
    rejectBody: ({ agent }) => [...agent.custom_functions, ...Object.values(agent.mcp_servers)]
      .some(tool => Object.values(tool.headers ?? {}).some(value => value.startsWith('****')))
  });
  const fn = { name: 'lookup', url: 'https://example.com/lookup', headers: { Authorization: '****abcd', Accept: 'application/json' } };
  const server = { url: 'https://example.com/mcp', headers: { 'X-Private': '****', 'User-Agent': 'Fixture' }, allowed_tools: ['example'] };
  template.Agent.custom_functions = [fn];
  for (const servers of [[server], { fixture: server }]) {
    template.Agent.mcp_servers = servers;
    const original = structuredClone(template);
    const missing = [{ tool: 'lookup', headers: ['Authorization'] },
      { tool: Array.isArray(servers) ? 'MCP server 1' : 'fixture', headers: ['X-Private'] }];
    const warning = `These tools will be created without their saved credentials; re-enter them in the dashboard: lookup (Authorization), ${missing[1].tool} (X-Private).`;
    const result = await createAgentWithPlaybook(added, { ...args, confirm(info) {
      assert.equal(calls.at(-1), 'GET');
      assert.deepEqual(info.missingToolHeaders, missing);
      assert.equal(toolCredentialsWarning(info.missingToolHeaders), warning);
      return true;
    } });
    const sent = calls.findLast(call => typeof call === 'object');
    const copiedServer = { ...server, headers: { 'User-Agent': 'Fixture' } };
    assert.equal(result.id, 'new-agent');
    assert.deepEqual(result.missingToolHeaders, missing);
    assert.equal(toolCredentialsWarning(result.missingToolHeaders, { created: true }), warning.replace('will be', 'were'));
    assert.deepEqual(sent.agent.custom_functions, [{ ...fn, headers: { Accept: 'application/json' } }]);
    assert.deepEqual(sent.agent.mcp_servers, Array.isArray(servers) ? [copiedServer] : { fixture: copiedServer });
    assert.deepEqual(sent.agent.tools, ['current_time', 'screen']);
    assert.deepEqual(sent.model, template.Model);
    assert.deepEqual(sent.voice, template.Voice);
    assert.deepEqual(template, original);
  }
});

test('preserves unmasked headers without a confirmation or success warning', async () => {
  const { template, calls, args } = setupCreate();
  const fn = { name: 'lookup', headers: { Accept: 'application/json' } };
  template.Agent.custom_functions = [fn];
  const result = await createAgentWithPlaybook(added, { ...args, confirm(info) {
    assert.equal(toolCredentialsWarning(info.missingToolHeaders), '');
    return true;
  } });
  assert.equal(toolCredentialsWarning(result.missingToolHeaders), '');
  assert.deepEqual(calls[2].agent.custom_functions, [fn]);
});

test('does not POST after cancellation or modify any agent when a new agent fails verification', async () => {
  const { calls, args } = setupCreate({ alterCreated(config) { config.Agent.playbooks = [existing]; } });
  await assert.rejects(createAgentWithPlaybook(added, { ...args, confirm: () => false }), /cancelled/);
  assert.deepEqual(calls, ['GET']);
  await assert.rejects(createAgentWithPlaybook(added, args), /could not be verified.*new-agent/);
  assert.deepEqual(calls.filter(item => typeof item === 'string'), ['GET', 'GET', 'POST', 'GET']);
});

test('omits empty tool headers and pipeline-only sections from a realtime create', async () => {
  const { template, calls, args } = setupCreate();
  template.Mode = 'realtime';
  template.Voice = { provider: 'fixture' };
  template.Transcriber = { provider: 'fixture' };
  template.WakeWord = {};
  template.Agent.custom_functions = [{ name: 'only-secret', headers: { Authorization: '****' } },
    { name: 'empty', headers: {} }, { name: 'list', headers: [] }, { name: 'none' }];
  const result = await createAgentWithPlaybook(added, args);
  const sent = calls.findLast(call => typeof call === 'object');
  assert.deepEqual(sent.agent.custom_functions, [{ name: 'only-secret' }, { name: 'empty' }, { name: 'list' }, { name: 'none' }]);
  assert.deepEqual(Object.keys(sent), ['agent_name', 'mode', 'model', 'agent']);
  assert.deepEqual(result.missingToolHeaders, [{ tool: 'only-secret', headers: ['Authorization'] }]);
});

test('lets MeetStream select the xAI realtime model without changing other copied settings', async () => {
  const { template, calls, args } = setupCreate();
  template.Mode = 'realtime';
  template.Model = { provider: 'xai', model: 'stored-model', voice: 'Ara', system_prompt: 'Keep this prompt.', temperature: 0.6 };
  await createAgentWithPlaybook(added, args);
  const sent = calls.find(call => typeof call === 'object');
  assert.deepEqual(sent.model, { provider: 'xai', voice: 'Ara', system_prompt: 'Keep this prompt.', temperature: 0.6 });
  assert.equal(template.Model.model, 'stored-model');
});

function setupServerError(statuses, { createdAnyway = false } = {}) {
  const template = { AgentConfigID: id, AgentName: 'Template', Mode: 'pipeline', Model: { provider: 'openai', model: 'fixture' },
    Agent: { tools: [] } };
  // An identical agent that existed before this save must never be mistaken for the one it created.
  const older = { AgentConfigID: 'older', AgentName: added.name, Mode: 'pipeline', Model: structuredClone(template.Model),
    Agent: { playbooks: [added], tools: ['screen'] } };
  const posts = [];
  const calls = [];
  let created;
  const api = miaClient('test-key', async (url, request) => {
    calls.push(request.method);
    if (request.method === 'GET') return Response.json({ agent_configs: [template, older, ...(created ? [created] : [])] });
    assert.equal(request.method, 'POST');
    const body = JSON.parse(request.body);
    posts.push(body);
    const status = statuses.shift();
    if (status === 200 || createdAnyway) {
      created = { AgentConfigID: `new-${posts.length}`, AgentName: body.agent_name, Mode: body.mode,
        Agent: structuredClone(body.agent), Model: structuredClone(body.model) };
    }
    if (status === 'transport') throw new Error('Connection closed after write');
    return status === 200 ? Response.json({ agent_config_id: created.AgentConfigID }) :
      Response.json({ detail: 'Rejected test-key' }, { status });
  });
  return { posts, calls, args: { templateId: id, api, confirm: () => true } };
}

test('does not repeat a POST after a server error even if the new agent is absent from the list', async () => {
  const { posts, calls, args } = setupServerError([500, 200]);
  await assert.rejects(createAgentWithPlaybook(added, args), {
    message: `MeetStream POST failed (HTTP 500): Rejected [redacted]. Check the dashboard for an agent named ${added.name} before retrying.`, status: 500
  });
  assert.equal(posts.length, 1);
  assert.deepEqual(calls, ['GET', 'POST']);
});

test('reports an ambiguous result when a POST creates an agent before a server or transport failure', async () => {
  for (const [status, message] of [[503, 'MeetStream POST failed (HTTP 503): Rejected [redacted].'],
    ['transport', 'MeetStream POST request failed.']]) {
    const { calls, args } = setupServerError([status, 200], { createdAnyway: true });
    await assert.rejects(createAgentWithPlaybook(added, args), {
      message: `${message} Check the dashboard for an agent named ${added.name} before retrying.`
    });
    assert.deepEqual(calls, ['GET', 'POST']);
  }
});

test('does not retry a client error', async () => {
  const { posts, args } = setupServerError([400]);
  await assert.rejects(createAgentWithPlaybook(added, args), { message: 'MeetStream POST failed (HTTP 400): Rejected [redacted]' });
  assert.equal(posts.length, 1);
});

test('removes an old my-browser block from the prompt and keeps chat input on', async () => {
  const { config, original, payloads, storage, args } = setup();
  config.Model.system_prompt = managedPrompt;
  const before = structuredClone(config);
  await removeMyBrowserSetup({ ...args, confirm: ({ config: shown }) => {
    assert.deepEqual(shown, before);
    assert.deepEqual(storage.values, {});
    assert.equal(payloads.length, 0);
    return true;
  } });
  assert.deepEqual(Object.values(storage.values), [before]);
  assert.deepEqual(payloads[0], { agent_config_id: id, model: { ...original.Model, system_prompt: 'Keep this prompt.' },
    agent: { ...original.Agent, chat_input: true } });
  assert.equal(hasMyBrowserBlock(config), false);
  assert.deepEqual(config.Voice, original.Voice);
});

const oldBrowserBlock = '[browser-playbook-recorder:my-browser]\nRun existing.\n[/browser-playbook-recorder:my-browser]';
const pacingLine = 'When you run a playbook in your browser, pause about 3 seconds after each step before the next one so people ' +
  'in the meeting can follow what changed. Do not skip steps or change their order.';
const pacingBlock = `[browser-playbook-recorder:pacing]\n${pacingLine}\n[/browser-playbook-recorder:pacing]`;
const recoveryLine = "When you run a playbook in your browser and cannot find a step's target, do not give up at once. Look at the screen " +
  'for the visible control that best matches the step (its text, label, icon or place on the page), use it, and say in one ' +
  'short sentence what you clicked. If nothing on the screen matches, tell the meeting which step you could not do and stop ' +
  'the playbook. Do not skip steps or change their order.';
const recoveryBlock = `[browser-playbook-recorder:recovery]\n${recoveryLine}\n[/browser-playbook-recorder:recovery]`;
const promptWith = (rest, ...blocks) => [rest, ...blocks].join('\n\n');

test('saving a playbook removes old pacing and recovery blocks and keeps the rest of the prompt byte for byte', async () => {
  const rest = 'You are Mia.\r\n  Keep  this  spacing.\r\nTrailing note.';
  for (const blocks of [[pacingBlock], [recoveryBlock], [pacingBlock, recoveryBlock]]) {
    const { config, original, payloads, args } = setup();
    config.Model.system_prompt = promptWith(rest, ...blocks);
    assert.equal(hasRetiredPromptLines(config), true);
    let info;
    await savePlaybook(added, { ...args, confirm: data => { info = data; return true; } });
    assert.equal(info.removesRetiredLines, true);
    assert.equal(info.removesMyBrowserPrompt, false);
    assert.equal(config.Model.system_prompt, rest);
    assert.equal(hasRetiredPromptLines(config), false);
    assert.deepEqual(payloads, [{ agent_config_id: id, agent: { ...original.Agent, playbooks: [existing, added] },
      model: { ...original.Model, system_prompt: rest } }]);
  }
});

test('a retired block in the middle of the prompt is removed with only its own text', async () => {
  for (const block of [pacingBlock, recoveryBlock]) {
    const { config, payloads, args } = setup();
    config.Model.system_prompt = `Before.\n\n${block}\n\nAfter.`;
    await savePlaybook(added, args);
    assert.equal(config.Model.system_prompt, 'Before.\n\nAfter.');
    assert.equal(payloads[0].model.system_prompt, 'Before.\n\nAfter.');
  }
});

test('every copy of a retired block is removed', async () => {
  for (const block of [pacingBlock, recoveryBlock]) {
    const { payloads, config, args } = setup();
    config.Model.system_prompt = `Before.\n\n${block}\n\nMiddle.\n\n${block}\n\nAfter.`;
    await savePlaybook(added, args);
    assert.equal(payloads[0].model.system_prompt, 'Before.\n\nMiddle.\n\nAfter.');
  }
});

test('a prompt without old blocks is left byte for byte and no Model section is sent', async () => {
  for (const prompt of ['Keep this prompt.', 'You are Mia.\r\n  Keep  this  spacing.\r\n',
    'The text mentions [browser-playbook-recorder:pacing] but is not a block.\n']) {
    const { config, original, payloads, args } = setup();
    config.Model.system_prompt = prompt;
    assert.equal(hasRetiredPromptLines(config), false);
    let info;
    await savePlaybook(added, { ...args, confirm: data => { info = data; return true; } });
    assert.equal(info.removesRetiredLines, false);
    assert.equal(info.removesMyBrowserPrompt, false);
    assert.equal(config.Model.system_prompt, prompt);
    assert.deepEqual(payloads, [{ agent_config_id: id, agent: { ...original.Agent, playbooks: [existing, added] } }]);
    assert.equal('model' in payloads[0], false);
  }
});

test('setting up MIA’s browser removes old pacing and recovery blocks and says so at confirmation', async () => {
  const rest = 'Keep this prompt.\r\n  Keep  this  spacing.';
  for (const [prompt, removesRetiredLines] of [[promptWith(rest, oldBrowserBlock), false],
    [promptWith(rest, oldBrowserBlock, pacingBlock, recoveryBlock), true]]) {
    const { config, original, payloads, args } = setup();
    config.Model.system_prompt = prompt;
    let info;
    await removeMyBrowserSetup({ ...args, confirm: data => { info = data; return true; } });
    assert.equal(info.removesRetiredLines, removesRetiredLines);
    assert.equal(config.Model.system_prompt, rest);
    assert.deepEqual(payloads, [{ agent_config_id: id, model: { ...original.Model, system_prompt: rest },
      agent: { ...original.Agent, chat_input: true } }]);
  }
});

test('creating a new agent strips old pacing and recovery blocks from the template prompt', async () => {
  const rest = 'Keep this prompt.\r\n  Keep  this  spacing.\r\n';
  const { template, calls, args } = setupCreate();
  template.Model.system_prompt = promptWith(rest, pacingBlock, recoveryBlock);
  await createAgentWithPlaybook(added, args);
  assert.deepEqual(calls[2].model, { ...template.Model, system_prompt: rest });
  assert.equal(template.Model.system_prompt, promptWith(rest, pacingBlock, recoveryBlock));
});

test('rejects a new agent when its verified prompt still has a retired block', async () => {
  for (const block of [pacingBlock, recoveryBlock]) {
    const prompt = promptWith('Keep this prompt.', block);
    const { template, args } = setupCreate({ alterCreated(config) { config.Model.system_prompt = prompt; } });
    template.Model.system_prompt = prompt;
    await assert.rejects(createAgentWithPlaybook(added, args), /could not be verified/);
  }
});

test('every agent write removes old pacing and recovery blocks and keeps the rest of the prompt byte for byte', async () => {
  const rest = 'Keep this prompt.\r\n  Keep  this  spacing.\r\n';
  const withRetired = promptWith(rest, pacingBlock, recoveryBlock);
  const withOldBlocks = promptWith(withRetired, oldBrowserBlock);
  const kept = () => {
    const { config, args } = setup();
    config.Model.system_prompt = withOldBlocks;
    return { config, args };
  };
  // Add a playbook, then replace it (Save website), both removing every old block.
  let { config, args } = kept();
  await savePlaybook(added, args);
  assert.equal(config.Model.system_prompt, rest);
  config.Model.system_prompt = withOldBlocks;
  await savePlaybook({ ...added, steps: [{ type: 'say', text: 'Changed website' }] }, { ...args, replace: true });
  assert.equal(config.Model.system_prompt, rest);
  // Set up agent for MIA's browser removes them too.
  ({ config, args } = kept());
  await removeMyBrowserSetup(args);
  assert.equal(config.Model.system_prompt, rest);
  // Restore writes back the backed-up prompt unchanged, old blocks included.
  ({ config, args } = kept());
  await savePlaybook(added, args);
  config.Model.system_prompt = 'Changed elsewhere.';
  await restoreLastBackup(args);
  assert.equal(config.Model.system_prompt, withOldBlocks);
  // Save as NEW agent copies the template prompt without the old blocks.
  for (const templatePrompt of [rest, withRetired, withOldBlocks]) {
    const { template, calls, args: createArgs } = setupCreate();
    template.Model.system_prompt = templatePrompt;
    await createAgentWithPlaybook(added, createArgs);
    assert.equal(calls.find(call => typeof call === 'object').model.system_prompt, rest);
  }
});

test('restores both stored sections when setup setup verification fails', async () => {
  const { config, original, payloads, storage, args } = setup({ toolCredentials: true, afterPut(config, count) {
    if (count === 1) config.Agent = structuredClone(original.Agent);
  } });
  await assert.rejects(removeMyBrowserSetup(args), /Model and Agent sections were restored from backup/);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0].agent.custom_functions, original.Agent.custom_functions);
  assert.deepEqual(payloads[0].agent.mcp_servers, original.Agent.mcp_servers);
  assert.deepEqual(payloads[1], { agent_config_id: id, model: original.Model, agent: original.Agent });
  assert.deepEqual(config.Model, original.Model);
  assert.deepEqual(config.Agent, original.Agent);
  assert.deepEqual(Object.values(storage.values), [original]);
});

test('accepts a setup PUT that applied before the request failed', async () => {
  const { config, payloads, args } = setup({ afterPut(_config, count) {
    if (count === 1) throw new Error('Connection closed after write');
  } });
  assert.deepEqual(await removeMyBrowserSetup(args), config);
  assert.equal(config.Agent.chat_input, true);
  assert.equal(payloads.length, 1);
});

test('restores and verifies both sections when a throwing PUT only partly applied', async () => {
  const { config, original, payloads, args } = setup({ afterPut(current, count) {
    if (count === 1) {
      current.Agent = structuredClone(original.Agent);
      throw new Error('Connection closed during write');
    }
  } });
  await assert.rejects(removeMyBrowserSetup(args), /Model and Agent sections were restored from backup/);
  assert.deepEqual(payloads[1], { agent_config_id: id, model: original.Model, agent: original.Agent });
  assert.deepEqual(config.Model, original.Model);
  assert.deepEqual(config.Agent, original.Agent);
});

test('restores both backed-up sections when the Model changed', async () => {
  const { config, original, payloads, storage, args } = setup({ toolCredentials: true });
  await storage.set({ 'agent-backup:agent-001:fixture': original });
  config.Model.system_prompt = 'Changed prompt';
  config.Agent.playbooks = [added];
  await restoreLastBackup(args);
  assert.deepEqual(payloads, [{ agent_config_id: id, model: original.Model, agent: original.Agent }]);
  assert.deepEqual(config.Model, original.Model);
  assert.deepEqual(config.Agent, original.Agent);
});

test('refuses to restore a stale mask or remove a currently saved tool credential', async () => {
  const { config, original, payloads, storage, args } = setup({ toolCredentials: true });
  await storage.set({ 'agent-backup:agent-001:fixture': original });
  config.Agent.custom_functions[0].headers.Authorization = '****efgh';
  config.Agent.mcp_servers.other = { url: 'https://example.com/other', headers: { 'X-Private': '****qrst' } };
  await assert.rejects(restoreLastBackup(args), /saved tool credentials for lookup, other/);
  assert.equal(payloads.length, 0);
});

test('does not send a rollback if a credential changed after setup', async () => {
  const { payloads, args } = setup({ toolCredentials: true, afterPut(config, count) {
    if (count === 1) config.Agent.custom_functions[0].headers.Authorization = '****efgh';
  } });
  await assert.rejects(removeMyBrowserSetup(args), /saved tool credentials for lookup/);
  assert.equal(payloads.length, 1);
});

test('retries a transient setup read failure before rolling back a partial write', async () => {
  let failedRead = false;
  const { config, original, payloads, args } = setup({ toolCredentials: true,
    beforeGet(putCount) {
      if (putCount === 1 && !failedRead) {
        failedRead = true;
        throw new Error('The first post-write read failed.');
      }
    },
    afterPut(current, count) { if (count === 1) current.Agent = structuredClone(original.Agent); }
  });
  await assert.rejects(removeMyBrowserSetup(args), /Model and Agent sections were restored from backup/);
  assert.equal(failedRead, true);
  assert.equal(payloads.length, 2);
  assert.deepEqual(config.Agent, original.Agent);
  assert.deepEqual(config.Model, original.Model);
});

test('preserves unrelated changes found after a transient setup read failure', async () => {
  let failedRead = false;
  const { config, payloads, args } = setup({ toolCredentials: true,
    beforeGet(putCount) {
      if (putCount === 1 && !failedRead) {
        failedRead = true;
        throw new Error('The first post-write read failed.');
      }
    },
    afterPut(current, count) { if (count === 1) current.Agent.instructions = 'A new dashboard edit.'; }
  });
  await assert.rejects(removeMyBrowserSetup(args), /changes outside this setup/);
  assert.equal(failedRead, true);
  assert.equal(payloads.length, 1);
  assert.equal(config.Agent.instructions, 'A new dashboard edit.');
});

test('restores only Agent if Model matches and reports a failed read-back', async () => {
  const { config, original, payloads, storage, args } = setup({ afterPut(current, count) {
    if (count === 2) current.Agent.playbooks = [];
  } });
  await storage.set({ 'agent-backup:agent-001:fixture': original });
  config.Agent.playbooks = [added];
  await restoreLastBackup(args);
  assert.deepEqual(payloads[0], { agent_config_id: id, agent: original.Agent });
  assert.deepEqual(config.Agent, original.Agent);
  assert.deepEqual(config.Model, original.Model);
  await assert.rejects(restoreLastBackup(args), /Restore verification failed/);
  assert.deepEqual(payloads[1], { agent_config_id: id, agent: original.Agent });
});

test('asks for confirmation with restoresModel true only when the backed-up Model differs', async () => {
  const { config, original, storage, args, payloads } = setup();
  await storage.set({ 'agent-backup:agent-001:fixture': original });
  const flags = [];
  const confirm = ({ restoresModel }) => {
    flags.push(restoresModel);
    return false;
  };
  await assert.rejects(restoreLastBackup({ ...args, confirm }), /Restore cancelled/);
  config.Model.system_prompt = 'Changed prompt';
  await assert.rejects(restoreLastBackup({ ...args, confirm }), /Restore cancelled/);
  assert.deepEqual(flags, [false, true]);
  assert.equal(payloads.length, 0);
});

test('accepts a restore PUT that applied before the request failed', async () => {
  const { config, original, payloads, storage, args } = setup({
    afterPut() { throw new Error('Connection closed after write'); }
  });
  await storage.set({ 'agent-backup:agent-001:fixture': original });
  config.Agent.playbooks = [added];
  config.Model.system_prompt = 'Changed prompt';
  await restoreLastBackup(args);
  assert.equal(payloads.length, 1);
  assert.deepEqual(config.Agent, original.Agent);
  assert.deepEqual(config.Model, original.Model);
});

test('reports verification failure when a restore PUT fails before applying', async () => {
  const { config, original, payloads, storage, args } = setup({
    beforePut() { throw new Error('Connection closed before write'); }
  });
  const key = 'agent-backup:agent-001:fixture';
  await storage.set({ [key]: original });
  config.Agent.playbooks = [added];
  await assert.rejects(restoreLastBackup(args), {
    message: 'Restore verification failed. The local backup is still available.'
  });
  assert.equal(payloads.length, 1);
  assert.deepEqual(config.Agent.playbooks, [added]);
  assert.deepEqual(storage.values[key], original);
});

test('creates a new agent without inheriting the template’s my-browser prompt', async () => {
  const { template, calls, args } = setupCreate();
  template.Model.system_prompt = managedPrompt;
  await createAgentWithPlaybook(added, args);
  assert.deepEqual(calls[2].model, { ...template.Model, system_prompt: 'Keep this prompt.' });
  assert.equal(template.Model.system_prompt, managedPrompt);
});

test('rejects a new agent when its verified prompt still has the my-browser block', async () => {
  const { template, args } = setupCreate({ alterCreated(config) { config.Model.system_prompt = managedPrompt; } });
  template.Model.system_prompt = managedPrompt;
  await assert.rejects(createAgentWithPlaybook(added, args), /could not be verified/);
});

test('converts typed playbook names to the saved format', () => {
  assert.equal(formatPlaybookName('Alert Tour'), 'alert-tour');
  assert.equal(formatPlaybookName('  Sales Demo #1 '), 'sales-demo-1');
  assert.equal(formatPlaybookName('ÄPI—Flow'), 'api-flow');
  assert.equal(formatPlaybookName('a'.repeat(60)), 'a'.repeat(40));
  assert.equal(formatPlaybookName(`${'b'.repeat(39)} tail`), 'b'.repeat(39));
  assert.equal(formatPlaybookName('!!!'), 'playbook');
  assert.equal(formatPlaybookName('__keep_inner-dash--'), 'keep_inner-dash');
  for (const name of ['Alert Tour', '  Sales Demo #1 ', 'ÄPI—Flow', 'a'.repeat(60), '!!!']) {
    assert.match(formatPlaybookName(name), /^[a-z0-9][a-z0-9_-]{0,39}$/);
  }
});

test('suggests the next free playbook name when the converted name is taken', () => {
  assert.equal(availablePlaybookName('alert-tour', []), 'alert-tour');
  assert.equal(availablePlaybookName('alert-tour', ['alert-tour']), 'alert-tour-2');
  assert.equal(availablePlaybookName('alert-tour', ['alert-tour', 'alert-tour-2']), 'alert-tour-3');
  const long = 'c'.repeat(40);
  assert.equal(availablePlaybookName(long, [long]), `${'c'.repeat(38)}-2`);
});

test('saves a 500-character description and blocks 501 before any write', async () => {
  const fits = { ...added, description: 'd'.repeat(descriptionLimit) };
  const tooLong = { ...added, description: 'd'.repeat(descriptionLimit + 1) };
  const created = setupCreate();
  await assert.rejects(createAgentWithPlaybook(tooLong, created.args), { message: descriptionTooLong });
  assert.equal(created.calls.includes('POST'), false);
  assert.equal((await createAgentWithPlaybook(fits, created.args)).id, 'new-agent');
  const saved = setup();
  await assert.rejects(savePlaybook(tooLong, saved.args), { message: descriptionTooLong });
  assert.equal(saved.puts.length, 0);
  await savePlaybook(fits, saved.args);
  assert.equal(saved.puts.length, 1);
});

test('keeps drafted descriptions within 500 characters at a word boundary', async () => {
  const { draftDescription } = await import('../lib/describe.js');
  const short = 'Run when someone asks.';
  assert.equal(fitDescription(short), short);
  assert.equal(fitDescription('x'.repeat(descriptionLimit)), 'x'.repeat(descriptionLimit));
  const long = fitDescription('word '.repeat(150));
  assert.ok([...long].length <= descriptionLimit);
  assert.match(long, /word…$/);
  const draft = fitDescription(draftDescription({ titles: ['T'.repeat(800)], steps: [] }, { name: 'n'.repeat(800) }));
  assert.ok([...draft].length <= descriptionLimit);
});

test('replaces a same-named playbook after a confirmation that says so', async () => {
  const { config, puts, args } = setup();
  const updated = { ...existing, description: 'Paced with Say steps', steps: [...existing.steps, { type: 'say', text: 'Next.' }] };
  let seen;
  await savePlaybook(updated, { ...args, replace: true, confirm: async info => { seen = info; return true; } });
  assert.equal(seen.replacing, existing.name);
  assert.equal(seen.before, seen.after);
  assert.equal(puts.length, 1);
  assert.deepEqual(config.Agent.playbooks.filter(item => item.name === existing.name), [updated]);
});

test('saving to an agent with old delay keys sends none of them and verifies, adding or replacing', async () => {
  const old = { name: 'old', description: 'Old', step_delay_ms: 3000, steps: [{ type: 'say', text: 'Old', delay_ms: 500, wait_ms: 200 }] };
  const cleaned = { name: 'old', description: 'Old', steps: [{ type: 'say', text: 'Old' }] };
  for (const [playbook, replace, expected] of [
    [{ ...added, steps: [{ type: 'wait', seconds: 3 }] }, false, [existing, cleaned]],
    [{ ...existing, description: 'Replaced' }, true, [cleaned]]
  ]) {
    const { config, puts, args } = setup();
    config.Agent.playbooks = [existing, structuredClone(old)];
    const result = await savePlaybook(playbook, { ...args, replace });
    assert.ok(result.backupKey);
    assert.equal(puts.length, 1);
    assert.doesNotMatch(JSON.stringify(puts[0]), /step_delay_ms|delay_ms|wait_ms/);
    assert.deepEqual(puts[0].playbooks, replace ? [playbook, ...expected] : [...expected, playbook]);
  }
});

test('setup, rollbacks and backup restore never re-send old delay keys and verify the cleaned form', async () => {
  const old = { name: 'old', description: 'Old', step_delay_ms: 3000, steps: [{ type: 'say', text: 'Old', delay_ms: 500 }] };
  const cleanedAgent = agent => ({ ...agent, playbooks: [existing, { name: 'old', description: 'Old', steps: [{ type: 'say', text: 'Old' }] }] });
  const dirty = config => { config.Agent.playbooks = [existing, structuredClone(old)]; return structuredClone(config); };
  const noDelayKeys = payloads => payloads.forEach(payload => assert.doesNotMatch(JSON.stringify(payload), /delay_ms|wait_ms/));

  // Set up agent for MIA's browser.
  let { config, payloads, args } = setup();
  let before = dirty(config);
  await removeMyBrowserSetup(args);
  noDelayKeys(payloads);
  assert.deepEqual(config.Agent, cleanedAgent({ ...before.Agent, chat_input: true }));

  // Its rollback, when the setup write does not verify.
  ({ config, payloads, args } = setup({ afterPut(current, count) { if (count === 1) current.Agent = structuredClone(before.Agent); } }));
  before = dirty(config);
  await assert.rejects(removeMyBrowserSetup(args), /Model and Agent sections were restored from backup/);
  assert.equal(payloads.length, 2);
  noDelayKeys(payloads);
  assert.deepEqual(config.Agent, cleanedAgent(before.Agent));

  // The save rollback, when the saved prompt still has the old block.
  ({ config, payloads, args } = setup({ afterPut(current, count) { if (count === 1) current.Model.system_prompt = managedPrompt; } }));
  config.Model.system_prompt = managedPrompt;
  before = dirty(config);
  await assert.rejects(savePlaybook(added, args), /restored from backup/);
  assert.equal(payloads.length, 2);
  noDelayKeys(payloads);
  assert.deepEqual(config.Agent, cleanedAgent(before.Agent));

  // Restore last backup taken before the keys were rejected.
  let storage;
  ({ config, payloads, args, storage } = setup());
  before = dirty(structuredClone(config));
  await storage.set({ [`agent-backup:${id}:2026-01-01T00:00:00.000Z:fixture`]: before });
  await restoreLastBackup(args);
  noDelayKeys(payloads);
  assert.deepEqual(config.Agent, cleanedAgent(before.Agent));
});

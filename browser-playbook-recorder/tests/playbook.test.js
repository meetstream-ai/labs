import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cleanPlaybook, mergePlaybook, validatePlaybook, verifySave } from '../src/core/playbook.js';

const previous = JSON.parse(readFileSync(new URL('../fixtures/playbook-all-steps.json', import.meta.url), 'utf8'));
const playbook = { name: 'demo', description: 'Demo', steps: [{ type: 'login', name: 'probe-login' }] };
const agent = { playbooks: previous, logins: [{ name: 'probe-login' }], unrelated: { enabled: true } };

test('validates every existing step shape and the name and count boundaries', () => {
  for (const existing of previous) assert.equal(validatePlaybook(existing), existing);
  assert.doesNotThrow(() => validatePlaybook({ ...playbook, name: 'x'.repeat(40), steps: Array(50).fill(playbook.steps[0]) }));
  for (const name of ['', 'Upper', '-leading', 'a space', 'x'.repeat(41)]) {
    assert.throws(() => validatePlaybook({ ...playbook, name }), /name must match/);
  }
  for (const count of [0, 51]) {
    assert.throws(() => validatePlaybook({ ...playbook, steps: Array(count).fill(playbook.steps[0]) }), /1–50/);
  }
  assert.throws(() => validatePlaybook({ ...playbook, description: null }), /description/);
});

test('rejects malformed step shapes', () => {
  for (const step of [
    { type: 'open', url: 'invalid' }, { type: 'open', url: 'https://user:pass@example.com/' },
    { type: 'click' }, { type: 'click', text: 'x', selector: '#x' }, { type: 'click', text: '' },
    { type: 'type', text: 'x', target: 'X', selector: '#x' }, { type: 'type', selector: '#x' },
    { type: 'type', text: 'x', selector: '#x', submit: false },
    { type: 'scroll', direction: 'left' }, { type: 'scroll', direction: 'up', amount: 'lots' },
    { type: 'key', keys: '' }, { type: 'wait_for' },
    { type: 'wait_for', selector: 'p', text: 'a' }, { type: 'wait_for', text: 'ok', timeout_ms: 0 },
    { type: 'say' }, { type: 'login', name: '' }, { type: 'hover' }, null
  ]) {
    assert.throws(() => validatePlaybook({ ...playbook, steps: [step] }), /Invalid playbook step 1/);
  }
});

test('appends without changing the stored playbooks, logins or unrelated fields', () => {
  const original = structuredClone(agent);
  const merged = mergePlaybook(agent, playbook);
  assert.deepEqual(merged, { ...original, playbooks: [...original.playbooks, playbook] });
  assert.deepEqual(agent, original);
  assert.throws(() => mergePlaybook(agent, previous[0]), /already exists/);
  assert.throws(() => mergePlaybook({ ...agent, playbooks: Array(20).fill(previous[0]) }, playbook), /20 playbooks/);
  assert.throws(() => mergePlaybook({ ...agent, logins: [] }, playbook), /Logins tab/);
});

test('verification detects missing or modified old or new playbooks', () => {
  const reordered = { steps: [{ name: 'probe-login', type: 'login' }], description: 'Demo', name: 'demo' };
  assert.equal(verifySave(agent, { playbooks: [reordered, ...previous] }, playbook), true);
  const reorderedSteps = { ...previous[0], steps: previous[0].steps.slice().reverse() };
  assert.equal(verifySave(agent, { playbooks: [reorderedSteps, playbook] }, playbook), false);
  for (const items of [[playbook], previous, [{ ...previous[0], description: 'changed' }, playbook]]) {
    assert.equal(verifySave(agent, { playbooks: items }, playbook), false);
  }
});

test('replaces a same-named playbook in place only when asked, and verifies the new version', () => {
  const updated = { ...previous[0], description: 'Updated' };
  const merged = mergePlaybook(agent, updated, { replace: true });
  assert.deepEqual(merged.playbooks, [updated, ...agent.playbooks.slice(1)]);
  assert.equal(merged.playbooks.length, agent.playbooks.length);
  assert.equal(verifySave(agent, { playbooks: merged.playbooks }, updated), true);
  assert.equal(verifySave(agent, { playbooks: agent.playbooks }, updated), false, 'the old version does not count');
  assert.throws(() => mergePlaybook(agent, updated), /already exists/);
});

test('accepts a wait step of 1 to 10 whole seconds and nothing else', () => {
  for (const seconds of [1, 3, 10]) assert.doesNotThrow(() => validatePlaybook({ ...playbook, steps: [{ type: 'wait', seconds }] }));
  for (const step of [{ type: 'wait' }, { type: 'wait', seconds: 0 }, { type: 'wait', seconds: 11 }, { type: 'wait', seconds: 2.5 },
    { type: 'wait', seconds: '3' }, { type: 'wait', seconds: 3, text: 'x' }]) {
    assert.throws(() => validatePlaybook({ ...playbook, steps: [step] }), /Invalid playbook step 1/);
  }
});

test('rejects playbook keys other than name, description and steps, and step delay keys', () => {
  for (const key of ['step_delay_ms', 'extra']) {
    assert.throws(() => validatePlaybook({ ...playbook, [key]: 1 }), new RegExp(`only have name, description and steps, not: ${key}`));
  }
  for (const key of ['delay_ms', 'wait_ms']) {
    assert.throws(() => validatePlaybook({ ...playbook, steps: [playbook.steps[0], { type: 'wait', seconds: 3, [key]: 500 }] }),
      new RegExp(`step 2 may not have ${key}`));
  }
});

test('saving drops old delay keys from the other stored playbooks and leaves clean ones untouched', () => {
  const old = { name: 'old', description: 'Old', step_delay_ms: 3000,
    steps: [{ type: 'open', url: 'https://example.com/', delay_ms: 500 }, { type: 'key', keys: 'Enter', wait_ms: 200 }, { type: 'scroll', direction: 'down' }] };
  const cleaned = { name: 'old', description: 'Old',
    steps: [{ type: 'open', url: 'https://example.com/' }, { type: 'key', keys: 'Enter' }, { type: 'scroll', direction: 'down' }] };
  const stored = { ...agent, playbooks: [old, ...previous] };
  const original = structuredClone(stored);
  const merged = mergePlaybook(stored, playbook);
  assert.deepEqual(merged.playbooks, [cleaned, ...previous, playbook]);
  assert.doesNotThrow(() => validatePlaybook(merged.playbooks[0]));
  merged.playbooks.slice(1, -1).forEach((item, index) => assert.equal(item, stored.playbooks[index + 1], 'clean playbooks are passed through as is'));
  assert.equal(merged.playbooks[0].steps[2], old.steps[2], 'clean steps are passed through as is');
  assert.deepEqual(stored, original);
  assert.equal(cleanPlaybook(previous[0]), previous[0]);
  // Replacing the old playbook itself also works, and verification expects the cleaned form of the rest.
  assert.deepEqual(mergePlaybook(stored, { ...cleaned, description: 'New' }, { replace: true }).playbooks[0].description, 'New');
  assert.equal(verifySave(stored, { playbooks: merged.playbooks }, playbook), true);
  assert.equal(verifySave(stored, { playbooks: [old, ...previous, playbook] }, playbook), false, 'the old keys must be gone');
});

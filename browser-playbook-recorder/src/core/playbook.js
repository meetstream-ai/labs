const namePattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function webUrl(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

export const maxSteps = 50;
// The API rejects any other playbook key, and these step keys on any step.
const playbookKeys = ['name', 'description', 'steps'];
const stepDelayKeys = ['delay_ms', 'wait_ms'];

export function validatePlaybook(playbook) {
  if (!object(playbook) || !nonempty(playbook.name) || !namePattern.test(playbook.name)) {
    throw new Error('Playbook name must match ^[a-z0-9][a-z0-9_-]{0,39}$.');
  }
  const unknown = Object.keys(playbook).filter(key => !playbookKeys.includes(key));
  if (unknown.length) throw new Error('A playbook may only have name, description and steps, not: ' + unknown.join(', ') + '.');
  if (typeof playbook.description !== 'string') throw new Error('Playbook description must be a string.');
  const { steps } = playbook;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps) {
    throw new Error(`A playbook must have 1–${maxSteps} steps.`);
  }

  const oneOf = (step, first, second) =>
    (nonempty(step[first]) && !Object.hasOwn(step, second)) ||
    (nonempty(step[second]) && !Object.hasOwn(step, first));
  const valid = {
    open: step => nonempty(step.url) && Boolean(webUrl(step.url)),
    click: step => oneOf(step, 'text', 'selector'),
    type: step => typeof step.text === 'string' && oneOf(step, 'target', 'selector') &&
      (!Object.hasOwn(step, 'submit') || step.submit === true),
    scroll: step => ['up', 'down', 'top', 'bottom'].includes(step.direction) &&
      (!Object.hasOwn(step, 'amount') || ['page', 'half', 'line'].includes(step.amount)),
    key: step => nonempty(step.keys),
    wait_for: step => oneOf(step, 'text', 'selector') &&
      (!Object.hasOwn(step, 'timeout_ms') || (Number.isSafeInteger(step.timeout_ms) && step.timeout_ms > 0)),
    say: step => nonempty(step.text),
    wait: step => Object.keys(step).length === 2 &&
      Number.isInteger(step.seconds) && step.seconds >= 1 && step.seconds <= 10,
    login: step => nonempty(step.name)
  };
  steps.forEach((step, index) => {
    const delay = object(step) && stepDelayKeys.find(key => Object.hasOwn(step, key));
    if (delay) throw new Error(`Playbook step ${index + 1} may not have ${delay}; use a wait step instead.`);
    if (!object(step) || !Object.hasOwn(valid, step.type) || !valid[step.type](step)) {
      throw new Error('Invalid playbook step ' + (index + 1) + '.');
    }
  });
  return playbook;
}

// Older saves left keys the API now rejects. Returns the playbook itself when there is nothing to drop.
export function cleanPlaybook(playbook) {
  if (!object(playbook) || !Array.isArray(playbook.steps)) return playbook;
  const dirtyStep = step => object(step) && stepDelayKeys.some(key => Object.hasOwn(step, key));
  if (Object.keys(playbook).every(key => playbookKeys.includes(key)) && !playbook.steps.some(dirtyStep)) return playbook;
  const kept = Object.fromEntries(playbookKeys.filter(key => Object.hasOwn(playbook, key)).map(key => [key, playbook[key]]));
  kept.steps = playbook.steps.map(step => dirtyStep(step)
    ? Object.fromEntries(Object.entries(step).filter(([key]) => !stepDelayKeys.includes(key))) : step);
  return kept;
}

// Every write of an Agent section goes through this, so no write re-sends rejected keys. Same object when clean.
export function cleanAgentPlaybooks(agent) {
  if (!Array.isArray(agent?.playbooks)) return agent;
  const playbooks = agent.playbooks.map(cleanPlaybook);
  return playbooks.every((item, index) => item === agent.playbooks[index]) ? agent : { ...agent, playbooks };
}

// replace: swap a same-named playbook in place instead of refusing the name.
export function mergePlaybook(agent, playbook, { replace = false } = {}) {
  agent = cleanAgentPlaybooks(agent);
  const previous = Object.hasOwn(agent, 'playbooks') ? agent.playbooks : [];
  if (!Array.isArray(previous)) throw new Error('The stored playbooks field is invalid.');
  const existing = previous.findIndex(item => item?.name === playbook.name);
  if (existing >= 0 && !replace) {
    throw new Error('A playbook with that name already exists.');
  }
  if (existing < 0 && previous.length >= 20) throw new Error('The agent already has at least 20 playbooks.');

  const logins = Array.isArray(agent.logins) ? agent.logins : [];
  for (const step of playbook.steps) {
    if (step.type === 'login' && !logins.some(login => login?.name === step.name)) {
      throw new Error('A referenced login is missing. Create it on the agent’s Logins tab in the dashboard.');
    }
  }
  return { ...agent, playbooks: existing >= 0 ? previous.with(existing, playbook) : [...previous, playbook] };
}

// The API returns JSON. Compare nested values and array order, ignoring object key order.
function equalJson(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => equalJson(value, right[index]));
  }
  if (!object(left) || !object(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJson(left[key], right[key]));
}

export function verifySave(previous, saved, added) {
  if (!Array.isArray(saved?.playbooks)) return false;
  const remaining = saved.playbooks.slice();
  // A replaced playbook is expected only in its new form.
  const others = (cleanAgentPlaybooks(previous).playbooks ?? []).filter(playbook => playbook?.name !== added.name);
  return [...others, added].every(playbook => {
    const index = remaining.findIndex(candidate => equalJson(candidate, playbook));
    if (index === -1) return false;
    remaining.splice(index, 1);
    return true;
  });
}

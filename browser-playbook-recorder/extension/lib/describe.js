const limit = 199;
const clean = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

function clickText(step) {
  const selector = step.selectors?.flat().find(value => /^(aria|text)\//.test(value));
  return clean(selector?.replace(/^(aria|text)\//, ''));
}

export function draftDescription(recording = {}, playbook = {}) {
  const steps = recording.steps ?? [];
  const typed = steps.filter(step => step.type === 'change').map(step => clean(step.value).toLowerCase()).filter(Boolean);
  // Drop any text that could echo a typed value.
  const safe = text => text && !typed.some(value => text.toLowerCase().includes(value));
  const title = (recording.titles ?? []).map(clean).find(safe);
  let host = '';
  try { host = new URL(steps.find(step => step.type === 'navigate')?.url).host; } catch {}
  const page = title || host || 'the recorded page';
  const topic = clean(playbook.name?.replace(/[-_]+/g, ' ')) || title || host || 'this workflow';
  const clicks = [];
  steps.forEach((step, index) => {
    const next = steps[index + 1];
    // A click that only focuses the field typed into next is not a main action.
    if (step.type !== 'click' || (next?.type === 'change' && JSON.stringify(next.selectors) === JSON.stringify(step.selectors))) return;
    const selector = step.selectors?.[0]?.[0];
    if (selector === 'aria/Password' || (selector === 'aria/Secret' && step.redacted === true)) return;
    const text = clickText(step);
    if (safe(text) && !clicks.includes(text) && clicks.length < 3) clicks.push(text);
  });
  const draft = `Run when someone asks to see ${topic}. Shows ${page}${clicks.length ? `, then ${clicks.join(' → ')}` : ''}.`;
  return draft.length <= limit ? draft : `${draft.slice(0, limit - 1).trimEnd()}…`;
}

// Keep what the person wrote; otherwise use the fresh draft.
export const nextDescription = (current, userWritten, draft) => userWritten && clean(current) ? current : draft;

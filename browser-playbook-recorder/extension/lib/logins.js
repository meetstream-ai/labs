// Login metadata the public API accepts. Passwords live in the account's
// secret store, matched by login name, and are saved only from the dashboard.

const fields = ['name', 'kind', 'start_url', 'allowed_domains'];
export const loginNamePattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const credentialKey = 'pendingCredential';
const credentialLifetime = 10 * 60_000;

export const loginMetadata = login => Object.fromEntries(fields.filter(key => login?.[key] !== undefined).map(key => [key, login[key]]));

export const referencedLogins = playbook =>
  [...new Set(playbook.steps.filter(step => step.type === 'login').map(step => step.name))];

const isPasswordChange = step => step?.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password';
export const hasSignIn = recording => Boolean(recording?.steps?.some(isPasswordChange));
// A saved password may be handed off only when exactly one change was typed into a field that was
// type=password when captured, whatever it was classified as, and that change is the sign-in password.
export const singleSignIn = recording => recording?.passwordFields?.length === 1 &&
  (recording.steps ?? []).filter(isPasswordChange).length === 1;

// The sign-in page is the last page opened before the password was typed.
export function newLoginFor(recording, name) {
  const steps = recording?.steps ?? [];
  const end = steps.findIndex(isPasswordChange);
  const page = steps.slice(0, end === -1 ? steps.length : end).findLast(step => step.type === 'navigate');
  let url;
  try { url = new URL(page.url); } catch { return; }
  const suggested = url.hostname.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/-+$/, '');
  return { name: name ?? suggested, kind: 'password', start_url: url.href, allowed_domains: [url.hostname] };
}

export const logInsUrl = id => `https://app.meetstream.ai/agents?agent=${encodeURIComponent(id)}&tab=logins`;

// Captured sign-in values stay in chrome.storage.session (memory only) under one key.
export async function keepCredential(storage, { id, username, password, paired, field }, now = Date.now()) {
  if (typeof password !== 'string' || !password) return;
  await storage.set({ [credentialKey]: { username: typeof username === 'string' ? username : '', password,
    paired: paired === true, recordingId: id, field: typeof field === 'string' ? field : undefined,
    expiresAt: now + credentialLifetime } });
}

export const clearCredential = storage => storage.remove(credentialKey);

// Reading the credential always deletes it.
export async function takeCredential(storage, now = Date.now()) {
  const value = (await storage.get(credentialKey))[credentialKey];
  await clearCredential(storage);
  return value && value.expiresAt > now ? { username: value.username, password: value.password, paired: value.paired === true } : undefined;
}

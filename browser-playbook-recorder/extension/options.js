import { followFocusOutline, highlightSetting } from './lib/focus-outline.js';
import { keySetting, miaClient } from './lib/save-browser.js';
import { retiredCleanupStatus } from './lib/retired-data.js';

const highlightSwitch = document.querySelector('#orange-highlight');
followFocusOutline(on => highlightSwitch.setAttribute('aria-checked', String(on)));

const storage = chrome.storage.local;
const form = document.querySelector('#settings');
const input = document.querySelector('#key');
const stored = document.querySelector('#stored');
const status = document.querySelector('#status');
const test = document.querySelector('#test');
const cleanupStatus = document.querySelector('#retired-cleanup-status');
function renderCleanupStatus(state) {
  cleanupStatus.textContent = state === 'complete' ? 'Retired settings and credentials have been cleared.'
    : state === 'incomplete' ? 'Retired-data cleanup is incomplete. Chrome will retry.'
      : 'Checking for retired settings and credentials…';
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes[retiredCleanupStatus]) renderCleanupStatus(changes[retiredCleanupStatus].newValue);
});
renderCleanupStatus();
chrome.storage.session.get(retiredCleanupStatus).then(stored => renderCleanupStatus(stored[retiredCleanupStatus]),
  () => { cleanupStatus.textContent = 'Could not verify retired-data cleanup.'; });

function setStatus(message, state) {
  status.textContent = message;
  status.dataset.state = state;
}

const readKey = async () => (await storage.get(keySetting))[keySetting];
const render = async () => {
  stored.textContent = await readKey() ? 'Saved key ••••••••' : 'No API key saved.';
};

form.addEventListener('submit', async event => {
  event.preventDefault();
  const key = input.value.trim();
  if (!key) {
    setStatus('Enter your MeetStream API key.', 'error');
    return;
  }
  try {
    await storage.set({ [keySetting]: key });
    input.value = '';
    await render();
    setStatus('API key saved on this browser.', 'success');
  } catch {
    setStatus('The API key could not be saved.', 'error');
  }
});

test.addEventListener('click', async () => {
  test.disabled = true;
  setStatus('Testing key…', 'waiting');
  try {
    const { length } = await miaClient(input.value.trim() || await readKey()).list();
    setStatus(`Connected. ${length} ${length === 1 ? 'agent' : 'agents'} found.`, 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    test.disabled = false;
  }
});

render().catch(() => setStatus('Could not read the saved key.', 'error'));

highlightSwitch.addEventListener('click', () => {
  const on = highlightSwitch.getAttribute('aria-checked') !== 'true';
  highlightSwitch.setAttribute('aria-checked', String(on));
  void storage.set({ [highlightSetting]: on });
});

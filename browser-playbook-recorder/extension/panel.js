import { cleanPlaybook, maxSteps, validatePlaybook, webUrl } from './core/playbook.js';
import { dropdownFallbackWarning, dropdownWarning, positionalSelector, positionWarning } from './core/convert.js';
import { draftDescription, nextDescription } from './lib/describe.js';
import { hasSignIn, loginNamePattern, newLoginFor, referencedLogins, singleSignIn } from './lib/logins.js';
import { launchIsTerminal, launchKey, launchStatus, meetingTabsQuery, resolveMeeting } from './lib/meet-launch.js';

// Passcodes stay out of the panel, which may be visible in a shared window.
const shownLink = link => link.split('?')[0];
import { convertForReview, privateWarning } from './lib/review.js';
import { previewPause, previewPauseKey } from './lib/runner.js';
import { hasOldPlaybooks, oldPlaybooksKey } from './lib/retired-data.js';
import { availablePlaybookName, createAgentWithPlaybook, descriptionLength, descriptionLimit, descriptionTooLong,
  fitDescription, formatPlaybookName, hasMyBrowserBlock, keySetting, miaClient, removeMyBrowserSetup, restoreLastBackup, savePlaybook,
  toolCredentialsWarning } from './lib/save-browser.js';
import { shouldWarnAboutVision } from './lib/vision.js';
import { followFocusOutline } from './lib/focus-outline.js';

followFocusOutline();

const byId = id => document.getElementById(id);
const modeTabs = [...byId('playbook-mode').querySelectorAll('[role="tab"]')];
const storage = chrome.storage.local;
const selectAgent = byId('agent');
const selectLogin = byId('login');
const runAgent = byId('run-agent');
const runPlaybook = byId('run-playbook');
const meetSteps = [...document.querySelectorAll('.meet-step')];
const meetSource = byId('meet-source');
const meetLinkInput = byId('meet-link');
const stepList = byId('steps');
const form = byId('playbook');
const destination = byId('destination');
const playbookName = byId('name');
const newAgentName = byId('agent-name');
const loginFollowup = byId('login-followup');
const description = byId('description');
const newLoginName = byId('new-login');
const newLoginValue = '__new__';
const savedLoginName = () => newLoginName.value.trim() ? formatPlaybookName(newLoginName.value) : '';
const loginValue = () => selectLogin.value === newLoginValue ? savedLoginName() : selectLogin.value;
const passwordSavePending = () => Boolean(passwordRequestId);
let descriptionWritten = false;
let recording;
let reviewedId;
let reviewedLogin = '';
let agents = [];
// A default login choice applies until the user picks one for the current recording.
let loginTouched = false;
// The login.open request whose password result the panel is waiting on.
let passwordRequestId = '';
let agentRefresh;
let agentRevision = 0;
let steps = [];
let dragFrom;
// Type steps a dropdown fell back to under the step limit; kept by object so edits and moves keep the note.
let fallbackSteps = new Set();
let acting = false;
let recordingAction = false;
let conversionError = false;
let runner;
let runnerAction = false;
let runnerError = '';
let savedPlaybooks = [];
let openMeetTabs = [];
let meetLink = '';
let meetEntry = null;
let launchAction = '';
let openStep = -1;
let focusedStep = -1;
let shownStep = -1;
let editingStart = false;
let backupAgents = new Set();
let miaHere = '';
let statusTimer;
let statusChecks = 0;
let lastStatusRefresh = -Infinity;
const statusCheckMs = 5_000;
const presenceCheckMs = 15_000;
const maxStatusChecks = 120;

const node = (tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
};
const option = (label, value) => new Option(label, value);
const shortId = id => id.length > 8 ? `${id.slice(0, 8)}…` : id;
const agentLabel = config => `${config.AgentName || 'Unnamed agent'} (${shortId(config.AgentConfigID)})`;
const createsAgent = () => destination.value === 'new';
// The typed name is converted to the saved format; an empty field has no name yet.
const savedName = () => playbookName.value.trim() ? formatPlaybookName(playbookName.value) : '';
// An invalid stored list counts as empty here; mergePlaybook rejects it when saving.
const takenNames = () => {
  const playbooks = createsAgent() ? [] : agents.find(config => config.AgentConfigID === selectAgent.value)?.Agent?.playbooks;
  return Array.isArray(playbooks) ? playbooks.map(item => item?.name) : [];
};
// The chosen existing agent already has this name: saving replaces it after confirmation.
const replacesPlaybook = () => !createsAgent() && takenNames().includes(savedName());
const selectedRunAgent = () => agents.find(config => config.AgentConfigID === runAgent.value);

function setStatus(id, message, state = 'neutral') {
  const status = byId(id);
  if (status.textContent !== message) status.textContent = message;
  status.dataset.state = state;
}

function showHint(id, message) {
  const hint = byId(id);
  hint.textContent = message;
  hint.hidden = !message;
}

function selectMode(selectedTab) {
  for (const tab of modeTabs) {
    const selected = tab === selectedTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  scheduleMeetStatus();
}

const startSite = byId('start-site');
const startUrlInput = byId('start-url');
const startSave = byId('start-save');
let startKey = '';
let startSaving = false;
const selectedRunPlaybook = () => savedPlaybooks[runPlaybook.value];
const startOf = playbook => playbook?.steps?.[0]?.type === 'open' ? playbook.steps[0].url : '';

function renderStartSite() {
  const playbook = selectedRunPlaybook();
  const start = startOf(playbook);
  byId('start-line').hidden = !playbook;
  byId('start-summary').textContent = start ? `Starts at ${start}` : 'No start website';
  byId('start-edit').textContent = editingStart ? 'Close' : 'Edit';
  byId('start-edit').setAttribute('aria-expanded', String(editingStart));
  startSite.hidden = !playbook || !editingStart;
  // Reset the field only when the selection or its saved website changes, never while typing.
  const key = playbook ? runPlaybook.value + '\n' + startOf(playbook) : '';
  if (key !== startKey) {
    startKey = key;
    startUrlInput.value = start;
  }
  const busy = acting || startSaving;
  startUrlInput.disabled = busy;
  const value = startUrlInput.value.trim();
  startSave.disabled = busy || !webUrl(value) || value === start;
}

function checkStartUrl() {
  const value = startUrlInput.value.trim();
  setStatus('start-url-status', value && !webUrl(value)
    ? 'Enter an http:// or https:// address without a user name or password.' : '', 'error');
  updateControls();
}

// Only the leading open step changes; other steps, the login and other playbooks stay as saved.
async function saveStartWebsite() {
  const playbook = selectedRunPlaybook();
  const url = webUrl(startUrlInput.value.trim())?.href;
  if (!playbook || !url || startSaving) return;
  // Patch the freshly read copy so steps saved elsewhere since this panel loaded are kept.
  const withStart = current => {
    // Drops delay keys older saves left, which the API now rejects.
    const clean = structuredClone(cleanPlaybook(current));
    const { steps } = clean;
    if (steps[0]?.type === 'open') steps[0] = { ...steps[0], url };
    else steps.unshift({ type: 'open', url });
    return clean;
  };
  startSaving = true;
  setStatus('start-url-status', 'Saving…', 'waiting');
  updateControls();
  let showedDialog = false;
  try {
    const id = runAgent.value;
    await navigator.locks.request(`mia-agent:${id}`, async () => {
      const api = await client();
      const current = (await api.get(id)).Agent?.playbooks?.find(item => item?.name === playbook.name);
      if (!current) throw new Error('This playbook is no longer on the agent. Refresh agents and try again.');
      return savePlaybook(validatePlaybook(withStart(current)), {
        id, api, storage, replace: true, confirm: info => {
          // savePlaybook re-reads the agent; refuse if the playbook changed between the two reads.
          const latest = info.config.Agent?.playbooks?.find(item => item?.name === playbook.name);
          if (JSON.stringify(latest) !== JSON.stringify(current)) {
            throw new Error('This playbook changed elsewhere. Refresh agents and try again.');
          }
          showedDialog = true;
          return confirmChange('existing', info);
        }
      });
    });
    await refreshAgents(true);
    setStatus('start-url-status', 'Start website saved.', 'success');
  } catch (error) {
    setStatus('start-url-status', error.message === 'Save cancelled.' ? '' : error.message, 'error');
  } finally {
    startSaving = false;
    updateControls();
    if (showedDialog) startSave.focus();
  }
}

// Adding, dragging and similar step edits wait while a recording or save is running.
const stepsLocked = () => acting || recordingAction || Boolean(recording?.active) || conversionError;
const previewIsActive = () => runner?.status === 'running' || runner?.status === 'paused';

function updateControls() {
  const running = previewIsActive();
  const agent = selectedRunAgent();
  const savingPassword = passwordSavePending();
  for (const id of ['refresh', 'run-refresh']) byId(id).disabled = Boolean(agentRefresh || acting);
  for (const button of loginFollowup.querySelectorAll('button')) button.disabled = savingPassword;
  byId('record').disabled = savingPassword || acting || recordingAction || runnerAction || running || Boolean(recording?.active);
  byId('stop').disabled = recordingAction || !recording?.active;
  byId('discard').disabled = savingPassword || acting || recordingAction || !recording;
  const stopRecordingHint = recording?.active ? 'Stop the recording first.' : '';
  const name = savedName();
  byId('name-preview-value').textContent = name;
  byId('name-preview').hidden = !name;
  const loginName = selectLogin.value === newLoginValue ? savedLoginName() : '';
  byId('new-login-preview-value').textContent = loginName;
  byId('new-login-preview').hidden = !loginName;
  // Live description counter: warning colour near the limit, error colour and a blocked Save above it.
  const length = descriptionLength(description.value);
  const tooLong = length > descriptionLimit;
  const counter = byId('description-count');
  counter.textContent = tooLong ? `${length} / ${descriptionLimit}. ${descriptionTooLong}` : `${length} / ${descriptionLimit}`;
  counter.classList.toggle('warning', !tooLong && length > descriptionLimit - 50);
  counter.dataset.state = tooLong ? 'error' : 'neutral';
  if (tooLong) description.setAttribute('aria-invalid', 'true');
  else description.removeAttribute('aria-invalid');
  const saveHint = stopRecordingHint ||
    (!name ? 'Add a playbook name.'
      : tooLong ? descriptionTooLong
      : !selectAgent.value ? (createsAgent() ? 'Choose a template agent.' : 'Choose an existing agent.')
      : conversionError ? 'Resolve the recording error.'
      : !steps.length ? 'Add a playbook step.' : '');
  byId('save').textContent = createsAgent() ? 'Save as NEW agent'
    : replacesPlaybook() ? 'Replace playbook on agent' : 'Add to existing agent';
  byId('save').disabled = savingPassword || acting || recordingAction || !recording || Boolean(saveHint);
  byId('preview').textContent = running ? 'Stop preview' : 'Preview';
  byId('preview').disabled = running ? runnerAction : !recording || Boolean(recording.active) ||
    conversionError || !steps.length || runnerAction || recordingAction || acting;
  byId('preview-pause').disabled = running || runnerAction;
  byId('preview-continue').hidden = runner?.status !== 'paused';
  byId('preview-continue').disabled = runnerAction;
  showHint('save-hint', recording ? saveHint : '');
  byId('restore').disabled = savingPassword || acting || createsAgent() || !backupAgents.has(selectAgent.value);
  destination.disabled = acting;
  for (const id of ['add-wait', 'wait-seconds', 'wait-where']) byId(id).disabled = stepsLocked();
  for (const handle of stepList.querySelectorAll('.drag-handle')) handle.draggable = !stepsLocked();
  runAgent.disabled = acting || Boolean(launchAction);
  runPlaybook.disabled = !savedPlaybooks.length;
  renderStartSite();
  const oldSetup = hasMyBrowserBlock(agent);
  const setup = byId('setup-run-agent');
  setup.hidden = !oldSetup;
  setup.disabled = !agent || acting || Boolean(agentRefresh);
  byId('setup-run-help').textContent = oldSetup
    ? 'This agent has old My Browser playbook instructions in its prompt. Remove them so Mia runs playbooks in her own browser.' : '';
  renderMeetLaunch();
}

const meetingSource = () => ({ kind: meetSource.value, value: meetLinkInput.value });

function canPollMeetStatus() {
  return !document.hidden && !byId('run-controls').hidden && Boolean(meetEntry?.botId) &&
    !launchIsTerminal(meetEntry.status);
}

function scheduleMeetStatus() {
  const admitted = meetEntry?.status === 'admitted';
  if (!canPollMeetStatus() || launchAction || (!admitted && statusChecks >= maxStatusChecks)) {
    clearTimeout(statusTimer);
    statusTimer = undefined;
    return;
  }
  if (statusTimer !== undefined) return;
  statusTimer = setTimeout(() => {
    statusTimer = undefined;
    if (!canPollMeetStatus() || launchAction) return;
    if (meetEntry.status !== 'admitted') statusChecks++;
    void controlMeetLaunch(true, true);
  }, admitted ? presenceCheckMs : statusCheckMs);
}

function refreshVisibleMeetStatus() {
  scheduleMeetStatus();
  // Visibility and focus can both fire when the panel comes to the front.
  if (canPollMeetStatus() && !launchAction && Date.now() - lastStatusRefresh >= 1_000) {
    void controlMeetLaunch(true, true);
  }
}

function applyMeetingEntry(entry) {
  if (entry?.status === 'admitted' && meetEntry?.status !== 'admitted') statusChecks = 0;
  if (entry?.status === 'ended' && meetEntry?.status !== 'ended' && miaHere === meetLink) miaHere = '';
  meetEntry = entry;
  renderMeetLaunch();
}

function renderMeetLaunch() {
  const terminal = meetEntry && launchIsTerminal(meetEntry.status);
  const retry = meetEntry?.status === 'unknown';
  const sameAgent = meetEntry?.agentId === runAgent.value;
  const send = byId('meet-send');
  send.disabled = !meetLink || meetEntry === undefined || !selectedRunAgent() || Boolean(launchAction || acting || passwordSavePending()) ||
    Boolean(meetEntry && !terminal && !(retry && sameAgent));
  send.textContent = retry && sameAgent ? 'Retry sending Mia' : 'Send Mia to the meeting';
  const refresh = byId('meet-refresh');
  refresh.hidden = !meetEntry?.botId || terminal;
  refresh.disabled = Boolean(launchAction);
  meetSource.disabled = meetLinkInput.disabled = Boolean(launchAction);
  const agent = agents.find(config => config.AgentConfigID === meetEntry?.agentId);
  const busy = { send: 'Sending request…', refresh: 'Refreshing status…' }[launchAction];
  const message = retry && !sameAgent ? 'Send could not be confirmed. Select the original agent to retry.' : launchStatus[meetEntry?.status];
  const state = busy ? 'waiting' : meetEntry?.status === 'admitted' ? 'success'
    : ['rejected', 'failed', 'unknown'].includes(meetEntry?.status) ? 'error' : terminal ? 'neutral' : 'waiting';
  const text = busy || message || '';
  byId('meet-launch-agent').textContent = meetEntry && text ? `${agent ? agentLabel(agent) : shortId(meetEntry.agentId)}: ` : '';
  setStatus('meet-launch-status', text, state);
  // Another agent's admitted bot does not make the selected agent ready; the presenter can still confirm Mia is here.
  byId('meet-here').hidden = selectedAgentAdmitted() || Boolean(launchAction);
  scheduleMeetStatus();
  renderMeetSteps();
}

const lockedHints = ['', 'After an agent is ready', 'After a playbook is chosen', 'After the meeting is picked',
  'After Mia is in the meeting'];
const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };

function selectedAgentAdmitted() {
  return meetEntry?.status === 'admitted' && meetEntry.agentId === selectedRunAgent()?.AgentConfigID;
}

function renderMeetSteps() {
  const agent = selectedRunAgent();
  const playbook = selectedRunPlaybook();
  const admitted = selectedAgentAdmitted();
  const done = [
    Boolean(agent) && !hasMyBrowserBlock(agent),
    Boolean(playbook),
    Boolean(meetLink),
    admitted || Boolean(meetLink && miaHere === meetLink)
  ];
  const current = [...done, false].indexOf(false);
  // Checked before the step collapses and hides the focused button.
  const focusInBring = meetSteps[3].contains(document.activeElement);
  const host = hostOf(startOf(playbook));
  const summaries = [
    agent ? agentLabel(agent) : '',
    playbook ? playbook.name + (host ? ` · ${host}` : '') : '',
    shownLink(meetLink).replace(/^https:\/\//, '') + (meetSource.value === 'open' ? ' (open tab)' : ''),
    admitted ? 'Mia is in the meeting' : 'Mia is already in the meeting'
  ];
  if (meetSteps[openStep] && openStep >= current) openStep = -1;
  meetSteps.forEach((step, index) => {
    const state = index < current ? 'done' : index === current ? 'current' : 'locked';
    const open = state === 'current' || openStep === index || focusedStep === index;
    step.dataset.state = state;
    step.querySelector('.step-dot').textContent = state === 'done' ? '✓' : String(index + 1);
    step.querySelector('.step-content').hidden = !open;
    step.querySelector('.step-summary').textContent = state === 'done' ? summaries[index] : state === 'locked' ? lockedHints[index] : '';
    const change = step.querySelector('.step-head .step-change');
    if (!change) return;
    change.hidden = state !== 'done';
    change.textContent = open ? 'Done' : 'Change';
    change.setAttribute('aria-expanded', String(open));
  });
  const ask = byId('meet-ask');
  ask.hidden = !playbook || current !== 4;
  ask.textContent = playbook ? `Ask Mia to run the ${playbook.name} playbook.` : '';
  // Once Mia is in, keyboard focus follows the flow to Ask Mia instead of falling to the page.
  if (current === 4 && shownStep === 3 && focusInBring) byId('meet-step-ask').focus();
  shownStep = current;
}

async function updateMeetingTarget() {
  let link = '';
  let hint;
  try {
    link = resolveMeeting(meetingSource(), openMeetTabs);
    hint = `Google Meet: ${shownLink(link)}`;
  } catch (error) {
    hint = error.message;
  }
  const target = byId('meet-target');
  if (target.textContent !== hint) target.textContent = hint;
  if (link === meetLink) return;
  meetLink = link;
  statusChecks = 0;
  lastStatusRefresh = -Infinity;
  meetEntry = link ? undefined : null;
  setStatus('meet-launch-error', '', 'error');
  renderMeetLaunch();
  if (!link) return;
  const key = launchKey(link);
  const values = await storage.get(key);
  if (link === meetLink && meetEntry === undefined) {
    applyMeetingEntry(values[key] ?? null);
  }
}

async function refreshMeetingTabs() {
  openMeetTabs = await chrome.tabs.query(meetingTabsQuery);
  await updateMeetingTarget();
}

function renderRunner(value) {
  runner = value;
  const status = runner?.status;
  const state = runnerError || status === 'failed' ? 'error'
    : status === 'finished' ? 'success' : ['running', 'paused'].includes(status) ? 'waiting' : 'neutral';
  setStatus('preview-status', runnerError || runner?.message || '', state);
  updateControls();
}

function renderSavedPlaybooks(previous = savedPlaybooks[runPlaybook.value]?.name) {
  const list = selectedRunAgent()?.Agent?.playbooks;
  savedPlaybooks = Array.isArray(list) ? list.filter(item => typeof item?.name === 'string' && item.name) : [];
  runPlaybook.replaceChildren(option('Choose a playbook', ''), ...savedPlaybooks.map((item, index) => option(item.name, String(index))));
  const selected = savedPlaybooks.findIndex(item => item.name === previous);
  if (selected >= 0) runPlaybook.value = String(selected);
  showHint('playbooks-empty', selectedRunAgent() && !savedPlaybooks.length
    ? 'This agent has no saved playbooks yet.' : '');
  updateControls();
}

async function refreshBackups() {
  backupAgents = new Set(Object.keys(await storage.get(null))
    .filter(key => key.startsWith('agent-backup:')).map(key => key.split(':')[1]));
  updateControls();
}

function renderDestination() {
  const isNew = createsAgent();
  byId('agent-name-label').hidden = byId('agent-name-help').hidden = !isNew || !recording;
  byId('agent-label').textContent = isNew ? 'Template agent' : 'Existing agent';
  selectAgent.options[0].textContent = isNew ? 'Choose a template agent' : 'Choose an agent';
  byId('restore').hidden = isNew;
  updateControls();
}

const titles = { open: 'Open page', click: 'Click', type: 'Type', key: 'Press keys', scroll: 'Scroll',
  wait_for: 'Wait for', wait: 'Wait', login: 'Log in' };

const positionOnly = step => step.type === 'click' && positionalSelector(step.selector);

// The converter warns on a click found only by its :nth-of-type position. The note and banner follow the
// current steps, so editing that target updates them at once.
function showPositionNote(row, step) {
  row.querySelector(':scope > .position-note')?.remove();
  if (positionOnly(step)) {
    const note = node('p', positionWarning);
    note.className = 'warning position-note';
    const actions = row.querySelector(':scope > .actions');
    if (actions) actions.before(note);
    else row.append(note);
  }
  const positions = steps.filter(positionOnly).length;
  byId('position-warning').hidden = !positions;
  byId('position-warning').textContent = positions > 1
    ? `${positions} clicks are saved only by their position on the page, so MIA's browser may not find them. Test them with Preview, or re-record them.`
    : positionWarning;
}

function renderSteps() {
  stepList.replaceChildren(...steps.map((step, index) => {
    const row = node('li');
    const handle = node('span', '⠿');
    handle.className = 'drag-handle';
    handle.title = 'Drag to reorder';
    handle.setAttribute('aria-hidden', 'true');
    handle.draggable = !stepsLocked();
    handle.addEventListener('dragstart', event => {
      if (stepsLocked()) return event.preventDefault();
      dragFrom = index;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
      event.dataTransfer.setDragImage?.(row, 16, 16);
      row.classList.add('dragging');
    });
    // A cancelled drag clears its indicator; a completed drop has already re-rendered.
    handle.addEventListener('dragend', () => {
      if (dragFrom === undefined) return;
      dragFrom = undefined;
      renderSteps();
    });
    row.addEventListener('dragover', event => {
      if (dragFrom === undefined) return;
      event.preventDefault();
      const after = event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
      for (const other of stepList.children) other.classList.remove('drop-before', 'drop-after');
      row.classList.add(after ? 'drop-after' : 'drop-before');
    });
    row.addEventListener('drop', event => {
      if (dragFrom === undefined) return;
      event.preventDefault();
      // The gap to drop into, in the order before the move; dropping a tile on itself keeps its place.
      const gap = index + (row.classList.contains('drop-after') ? 1 : 0);
      const from = dragFrom;
      dragFrom = undefined;
      const [moved] = steps.splice(from, 1);
      const to = gap - (from < gap ? 1 : 0);
      steps.splice(to, 0, moved);
      renderSteps();
      stepList.children[to]?.querySelector('input, select, textarea')?.focus();
    });
    row.append(handle, node('strong', titles[step.type]));
    const field = (labelText, input) => {
      const label = node('label', labelText);
      label.append(input);
      row.append(label);
      return input;
    };
    const text = (key, label, tag = 'input') => {
      const control = node(tag);
      control.className = tag === 'textarea' ? 'textarea' : 'input';
      control.value = step[key] ?? '';
      control.addEventListener('input', () => {
        step[key] = control.value;
        if (key === 'selector') showPositionNote(row, step);
      });
      field(label, control);
    };
    const choice = (key, label, values) => {
      const control = node('select');
      control.className = 'select';
      control.append(...values.map(([label, value]) => option(label, value)));
      control.value = step[key] ?? '';
      control.addEventListener('change', () => {
        if (control.value) step[key] = control.value;
        else delete step[key];
      });
      field(label, control);
    };
    const target = (textKey, cssLabel) => {
      const key = Object.hasOwn(step, 'selector') ? 'selector' : textKey;
      const control = node('select');
      control.className = 'select';
      control.append(option('Text or label', textKey), option('CSS selector', 'selector'));
      control.value = key;
      control.addEventListener('change', () => {
        step[control.value] = step[key];
        delete step[key];
        renderSteps();
        stepList.children[index]?.querySelector('select')?.focus();
      });
      field('Target by', control);
      text(key, key === 'selector' ? cssLabel : 'Target text');
    };

    switch (step.type) {
      case 'open': text('url', 'URL'); break;
      case 'click': target('text', 'CSS selector'); break;
      case 'type': {
        target('target', 'CSS selector');
        text('text', 'Text to type', 'textarea');
        const submit = node('input');
        submit.type = 'checkbox';
        submit.checked = step.submit === true;
        submit.addEventListener('change', () => {
          if (submit.checked) step.submit = true;
          else delete step.submit;
        });
        field('Submit with Enter', submit).parentElement.className = 'actions';
        break;
      }
      case 'key': text('keys', 'Keys'); break;
      case 'scroll':
        choice('direction', 'Direction', [['Up', 'up'], ['Down', 'down'], ['Top', 'top'], ['Bottom', 'bottom']]);
        choice('amount', 'Amount', [['Default', ''], ['Line', 'line'], ['Half page', 'half'], ['Page', 'page']]);
        break;
      case 'wait_for': {
        target('text', 'CSS selector');
        const timeout = node('input');
        timeout.className = 'input';
        timeout.type = 'number';
        timeout.min = '1';
        timeout.value = step.timeout_ms ?? '';
        timeout.addEventListener('input', () => {
          if (timeout.value) step.timeout_ms = timeout.valueAsNumber;
          else delete step.timeout_ms;
        });
        field('Timeout (ms)', timeout);
        break;
      }
      case 'wait': {
        const seconds = node('input');
        seconds.className = 'input';
        seconds.type = 'number';
        seconds.min = '1';
        seconds.max = '10';
        seconds.step = '1';
        seconds.value = step.seconds ?? '';
        seconds.addEventListener('input', () => { step.seconds = seconds.valueAsNumber; });
        field('Seconds (1–10)', seconds);
        break;
      }
      case 'login': text('name', 'Login name'); break;
    }
    if (fallbackSteps.has(step)) {
      const note = node('p', dropdownFallbackWarning);
      note.className = 'warning';
      row.append(note);
    }
    showPositionNote(row, step);

    const actions = node('div');
    actions.className = 'actions';
    function button(label, disabled, action) {
      const control = node('button', label);
      control.className = 'btn';
      control.type = 'button';
      control.disabled = disabled;
      control.setAttribute('aria-label', `${label} step ${index + 1}`);
      control.addEventListener('click', action);
      actions.append(control);
    }
    function move(direction) {
      const to = index + direction;
      [steps[index], steps[to]] = [steps[to], steps[index]];
      renderSteps();
      stepList.children[to]?.querySelector('input, select, textarea')?.focus();
    }
    button('Move up', index === 0, () => move(-1));
    button('Move down', index === steps.length - 1, () => move(1));
    button('Delete', false, () => {
      steps.splice(index, 1);
      renderSteps();
      updateControls();
      (stepList.children[Math.min(index, steps.length - 1)]?.querySelector('input, select, textarea') ?? byId('steps-title')).focus();
    });
    row.append(actions);
    return row;
  }));
}

function renderReview() {
  const login = loginValue();
  if (!recording || recording.active || (reviewedId === recording.id && reviewedLogin === login)) return;
  if (reviewedId === recording.id && reviewedLogin && login && !conversionError) {
    // Keep manual edits when switching between available logins.
    for (const step of steps) if (step.type === 'login' && step.name === reviewedLogin) step.name = login;
    reviewedLogin = login;
    renderSteps();
    return;
  }
  if (reviewedId !== recording.id) {
    description.value = nextDescription(description.value, descriptionWritten, fitDescription(draftDescription(recording, { name: savedName() })));
  }
  reviewedId = recording.id;
  reviewedLogin = login;
  conversionError = false;
  let lines = [];
  let message = '';
  let fallbacks = [];
  try {
    ({ steps, report: lines, fallbacks = [] } = convertForReview(recording, login || undefined));
  } catch (error) {
    steps = [];
    conversionError = true;
    message = error.message.includes('Secret recorded in field')
      ? selectLogin.value === newLoginValue && !login ? 'Enter a new login name.'
        : 'Choose a login below, or New login…, for the recorded sign-in.'
      : error.message;
  }
  byId('conversion-error').textContent = message;
  byId('conversion-error').hidden = !message;
  byId('report-lines').replaceChildren(...lines.map(line => node('li', line)));
  byId('report').hidden = !lines.length;
  const hasPrivate = lines.some(line => /cloud browser may not reach/i.test(line));
  byId('private-warning').hidden = !hasPrivate;
  byId('private-warning').textContent = privateWarning;
  // Saving stays allowed; the warning only matters for playbooks MIA's browser runs.
  // Keyboard dropdown steps run in MIA's browser; only type-step dropdowns warn, the step-limit fallback first.
  fallbackSteps = new Set(fallbacks.map(index => steps[index]));
  const dropdownText = fallbacks.length > 1
    ? `${fallbacks.length} dropdowns were saved as type steps to stay within ${maxSteps} steps. MIA's browser cannot choose those options, but Preview can still choose them in this browser when no other option has the same label.`
    : [dropdownFallbackWarning, dropdownWarning].find(text => lines.some(line => line.includes(text)));
  byId('dropdown-warning').hidden = !dropdownText;
  if (dropdownText) byId('dropdown-warning').textContent = dropdownText;
  byId('position-warning').hidden = true;
  renderSteps();
}

function renderRecording(value) {
  if (value?.id !== recording?.id) resetSignInState();
  recording = value;
  byId('save-fields').hidden = !recording;
  byId('save-review').hidden = !recording;
  byId('save-empty').hidden = Boolean(recording);
  byId('recording-status').textContent = recording?.active
    ? `Recording · ${recording.steps.length} captured steps`
    : recording?.notice || (recording ? 'Recording stopped. Review your playbook steps.' : 'Ready to record the active tab.');
  byId('other-tab-notice').textContent = recording?.active && recording.elsewhere
    ? 'Only the recorded tab is captured. Go back to it to keep recording.' : '';
  if (!recording || recording.active) {
    setStatus('preview-status', '');
  }
  if (!recording) {
    setStatus('wait-status', '');
    destination.value = 'new';
    steps = [];
    reviewedId = undefined;
    renderSteps();
  }
  renderLogins();
  renderDestination();
}

// A new or discarded recording starts the login choice fresh, with no password follow-up left over.
function resetSignInState() {
  loginTouched = false;
  newLoginName.value = '';
  resetLoginFollowup();
}

function renderNewLogin() {
  const isNew = selectLogin.value === newLoginValue;
  byId('new-login-label').hidden = !isNew;
  byId('new-login-help').hidden = !isNew;
  if (isNew && !newLoginName.value) newLoginName.value = newLoginFor(recording)?.name ?? '';
}

function renderLogins() {
  const agent = agents.find(config => config.AgentConfigID === selectAgent.value);
  const visionWarning = byId('vision-warning');
  const warn = Boolean(recording) && shouldWarnAboutVision(agent);
  visionWarning.textContent = warn
    ? "This agent's model may not be able to see images. MIA needs that to share its screen. You can still save."
    : '';
  visionWarning.hidden = !warn;
  const logins = Array.isArray(agent?.Agent?.logins) ? agent.Agent.logins : [];
  const previous = selectLogin.value;
  selectLogin.replaceChildren(option('No login', ''), ...logins.filter(login => login?.name)
    .map(login => option(login.name, login.name)),
    ...(hasSignIn(recording) && !recording.active ? [option('New login…', newLoginValue)] : []));
  if ([...selectLogin.options].some(item => item.value === previous)) selectLogin.value = previous;
  renderSignInCard();
  if (!loginTouched) applyLoginDefault(logins);
  renderNewLogin();
  renderReview();
  updateControls();
}

const signInDomain = () => newLoginFor(recording)?.allowed_domains?.[0] ?? '';

function renderSignInCard() {
  const show = Boolean(recording) && !recording.active && hasSignIn(recording);
  byId('sign-in-card').hidden = !show;
  byId('login-help').hidden = !show;
  if (!show) return;
  const domain = signInDomain();
  byId('sign-in-site').textContent = domain
    ? `This recording signs in to ${domain}.`
    : 'This recording includes a sign-in.';
}

// The recorded sign-in picks its login: an existing one for that domain, or a new one named after the site.
function applyLoginDefault(logins) {
  if (!recording || recording.active || !hasSignIn(recording)) return;
  const domain = signInDomain().toLowerCase();
  const match = domain && logins.find(login => login?.name && (Array.isArray(login.allowed_domains) ? login.allowed_domains : [])
    .some(item => typeof item === 'string' && item.toLowerCase() === domain));
  if (match) {
    selectLogin.value = match.name;
    return;
  }
  selectLogin.value = newLoginValue;
  newLoginName.value = newLoginFor(recording)?.name ?? '';
}

const client = async () => miaClient((await storage.get(keySetting))[keySetting]);

function openOptions() {
  return chrome.runtime.openOptionsPage();
}

function showAgentOptions(message) {
  const options = node('button', 'Options');
  options.type = 'button';
  options.className = 'btn btn-link inline-options';
  options.addEventListener('click', openOptions);
  byId('agents-status').replaceChildren(message, options, '.');
}

function refreshAgents(invalidate = false) {
  if (invalidate) agentRevision++;
  if (agentRefresh) return agentRefresh;
  agentRefresh = loadAgents().finally(() => {
    agentRefresh = undefined;
    updateControls();
  });
  updateControls();
  return agentRefresh;
}

async function loadAgents() {
  const status = byId('agents-status');
  status.textContent = 'Loading agents…';
  let revision;
  do {
    revision = agentRevision;
    try {
      const key = (await storage.get(keySetting))[keySetting];
      if (revision !== agentRevision) continue;
      const loaded = key?.trim() ? (await miaClient(key).list()).filter(config =>
        typeof config?.AgentConfigID === 'string' && config.AgentConfigID) : [];
      if (revision !== agentRevision) continue;
      const selected = selectAgent.value;
      const previousRunAgent = runAgent.value;
      const previousPlaybook = savedPlaybooks[runPlaybook.value]?.name;
      agents = loaded;
      selectAgent.replaceChildren(option('Choose an agent', ''), ...agents.map(config => option(agentLabel(config), config.AgentConfigID)));
      if (agents.some(config => config.AgentConfigID === selected)) selectAgent.value = selected;
      runAgent.replaceChildren(option('Choose an agent', ''), ...agents.map(config => option(agentLabel(config), config.AgentConfigID)));
      if (agents.some(config => config.AgentConfigID === previousRunAgent)) runAgent.value = previousRunAgent;
      renderSavedPlaybooks(runAgent.value === previousRunAgent ? previousPlaybook : null);
      renderLogins();
      renderDestination();
      if (!key?.trim()) showAgentOptions('Add your MeetStream API key in ');
      else if (!agents.length) showAgentOptions('No agents found. Check your API key in ');
      else status.textContent = '';
    } catch (error) {
      if (revision === agentRevision) status.textContent = error.message;
    }
  } while (revision !== agentRevision);
}

function confirmChange(action, { config, before, after, template, name, restoresModel, removesMyBrowserPrompt,
  agentName, meetingLink, missingToolHeaders, replacing, removesRetiredLines, passwordLogin, passwordWarning, oldCount }) {
  const dialog = byId('confirm');
  if (dialog.open) return Promise.resolve(false);
  const title = { new: 'Create a new agent?', existing: 'Add playbook to this agent?', restore: 'Restore last backup?',
    setup: "Set up agent for MIA's browser?",
    launch: 'Send Mia to Google Meet?', retry: 'Retry sending Mia to Google Meet?', old: 'Delete old playbooks?',
    password: 'Save recorded password?' };
  const label = { new: 'Create agent', existing: 'Add playbook', restore: 'Restore',
    setup: 'Set up agent', launch: 'Send Mia', retry: 'Retry send', old: 'Delete', password: 'Save password' };
  const changes = {
    setup: 'Remove the old My Browser playbook instructions from the system prompt and keep chat input enabled.',
    launch: shownLink(meetingLink ?? ''), retry: shownLink(meetingLink ?? ''),
    old: `Deletes ${oldCount} ${oldCount === 1 ? 'playbook' : 'playbooks'} from an earlier version without a download.`,
    password: 'MeetStream stores this password under the login name. Saving can replace the password other agents use under the same name.'
  };
  byId('confirm-title').textContent = replacing ? 'Replace playbook on this agent?' : title[action];
  byId('confirm-agent').textContent = action === 'old' ? 'They are not saved anywhere else.' : action === 'new' ? `Create ${name} using ${agentLabel(template)} as the template.` :
    action === 'password' ? `Login: ${passwordLogin}` : meetingLink ? agentName : agentLabel(config);
  byId('confirm-count').textContent = changes[action] ?? (action === 'new' ? 'Playbooks 0 → 1'
    : `${replacing ? `Replaces the saved ${replacing}. ` : ''}Playbooks ${before} → ${after}`);
  const toolWarning = toolCredentialsWarning(missingToolHeaders);
  if (toolWarning) byId('confirm-count').textContent += ` ${toolWarning}`;
  if (removesMyBrowserPrompt) {
    byId('confirm-count').textContent += ' Also removes the old My Browser playbook instructions from the system prompt.';
  }
  if (removesRetiredLines) byId('confirm-count').textContent += ' Also removes the old pacing/recovery lines from the system prompt.';
  if (passwordLogin && action !== 'password') {
    const count = byId('confirm-count');
    count.textContent = `${count.textContent.replace(/\.$/, '')}. You can then review and confirm saving the password for ${passwordLogin}.`;
  }
  if (passwordWarning) byId('confirm-count').textContent += ` ${passwordWarning}`;
  byId('confirm-description').hidden = action !== 'restore';
  byId('confirm-model-description').hidden = action !== 'restore' || !restoresModel;
  byId('confirm-action').textContent = replacing ? 'Replace playbook' : label[action];
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

// Only the worker holds the captured password; the panel learns whether it can still be handed over.
async function readHeldPassword(recordingId = recording?.id) {
  if (!recordingId) return { held: false, expired: false };
  const result = await chrome.runtime.sendMessage({ kind: 'login.held', recordingId }).catch(() => null);
  return { held: result?.held === true, expired: result?.expired === true };
}

function resetLoginFollowup() {
  passwordRequestId = '';
  loginFollowup.hidden = true;
  byId('password-status').hidden = true;
  setStatus('password-status', '');
  const open = byId('open-logins');
  open.hidden = true;
  open.disabled = false;
  delete open.dataset.loginName;
  delete open.dataset.agentId;
  byId('open-logins-why').hidden = true;
  byId('open-logins-why').textContent = '';
}

// The fallback belongs to the agent the playbook was saved to, which is not always the chosen one.
function showLoginFallback(name, why, agentId) {
  const open = byId('open-logins');
  open.textContent = `Open Logins tab to save password for ${name}`;
  open.dataset.loginName = name;
  open.dataset.agentId = agentId;
  open.hidden = false;
  open.disabled = false;
  byId('open-logins-why').textContent = why;
  byId('open-logins-why').hidden = !why;
  loginFollowup.hidden = false;
}

// Hands the recorded password to the dashboard once, the same way the Logins tab always asked for it.
async function openLoginsForSave(name, agentId, recordingId) {
  const requestId = crypto.randomUUID();
  passwordRequestId = requestId;
  byId('password-status').hidden = false;
  setStatus('password-status', 'Opening the Logins tab…', 'waiting');
  updateControls();
  const result = await chrome.runtime.sendMessage({ kind: 'login.open', name, agentId,
    recordingId, ownerRecordingId: recordingId, requestId }).catch(() => null);
  if (passwordRequestId !== requestId) return;
  if (result?.ok) {
    // The tab can close or navigate before the script reports whether Save worked.
    setTimeout(() => {
      if (passwordRequestId !== requestId) return;
      finishPasswordSave('The save could not be confirmed. Check the Logins tab.', 'error');
    }, 30_000);
  } else {
    // No tab opened, so offer the same button as the manual fallback; the playbook save itself succeeded.
    finishPasswordSave('The Logins tab did not open.', 'error');
    showLoginFallback(name, 'Open it and type the password.', agentId);
  }
}

const passwordWarnings = {
  shared: 'Another agent uses this login name. Review the shared password on the Logins tab before changing it.',
  unknown: 'Could not check whether another agent uses this login name. Review it on the Logins tab before changing the password.'
};

// Dashboard passwords can be shared by login name across agents in the account.
async function loginNameUse(api, agentId, name) {
  const normalized = name.toLowerCase();
  try {
    const configs = await api.list();
    return configs.some(config => config?.AgentConfigID !== agentId &&
      Array.isArray(config?.Agent?.logins) && config.Agent.logins.some(login =>
        typeof login?.name === 'string' && login.name.trim().toLowerCase() === normalized))
      ? 'shared' : 'available';
  } catch {
    return 'unknown';
  }
}

async function finishSignInSave({ agentId, api, createdLogin, signIn }) {
  resetLoginFollowup();
  if (!signIn) return;
  const { recordingId, login } = signIn;
  const changed = () => recording?.id !== recordingId || recording.active;
  // Recheck names after the write, since another agent can change while the dialog is open.
  const nameUse = createdLogin && signIn.nameUse === 'available' && !changed()
    ? await loginNameUse(api, agentId, login) : signIn.nameUse;
  // A recording that replaced the saved one has its own password, which this save never confirmed.
  const { held, expired } = changed() ? {} : await readHeldPassword(recordingId);
  if (changed()) {
    showLoginFallback(login, 'A new recording started before the password was handed over. Type it on the Logins tab.', agentId);
    return;
  }
  if (createdLogin) {
    if (passwordWarnings[nameUse]) {
      showLoginFallback(login, passwordWarnings[nameUse], agentId);
      return;
    }
    if (held && nameUse === 'available') {
      if (!await confirmChange('password', { passwordLogin: login })) {
        showLoginFallback(login, 'Playbook saved. You can enter the password on the Logins tab.', agentId);
        return;
      }
      const current = changed() ? {} : await readHeldPassword(recordingId);
      if (changed() || !current.held) {
        showLoginFallback(login, 'The recorded password is no longer available for this save. Type it on the Logins tab.', agentId);
        return;
      }
      byId('password-status').hidden = false;
      loginFollowup.hidden = false;
      await openLoginsForSave(login, agentId, recordingId);
      return;
    }
    showLoginFallback(login, held ? 'Type the password on the Logins tab.'
      : expired ? 'The recorded password expired after 10 minutes. Type it on the Logins tab.'
        : 'The recorded password was not captured. Type it on the Logins tab.', agentId);
    return;
  }
  // An existing login already has its own saved password, so the recording never overwrites it unasked.
  showLoginFallback(login, held
    ? 'This login is already on the agent. Type the password on the Logins tab to replace the stored one.'
    : 'The recorded password was not captured. Type it on the Logins tab.', agentId);
}

function finishPasswordSave(message, state = 'neutral') {
  passwordRequestId = '';
  byId('password-status').hidden = false;
  setStatus('password-status', message, state);
  updateControls();
}

// A playbook saved without a login step needs no password prefill.
const forgetCredential = () => chrome.runtime.sendMessage({ kind: 'login.forget' }).catch(() => {});

async function runMutation(action, trigger) {
  if (acting || passwordSavePending()) return;
  acting = true;
  updateControls();
  // One snapshot of the form and recording, taken before any wait, is what the dialog, write and handoff use.
  const id = selectAgent.value;
  const chosen = selectLogin.value;
  const login = loginValue();
  const newName = chosen === newLoginValue ? savedLoginName() : '';
  const source = recording;
  const draft = action === 'restore' ? undefined
    : { name: savedName(), description: description.value, steps: structuredClone(steps) };
  const signIn = source?.id && !source.active && login && hasSignIn(source) && singleSignIn(source) &&
    draft?.steps.some(step => step.type === 'login' && step.name === login)
    ? { recordingId: source.id, login } : undefined;
  // The recorded password is handed over only when this save creates the login, which the save reports.
  const heldForNewLogin = signIn && chosen === newLoginValue && (await readHeldPassword(signIn.recordingId)).held;
  let confirmedSignIn;
  let showedDialog = false;
  try {
    await navigator.locks.request(`mia-agent:${id}`, async () => {
      const api = await client();
      const args = { id, api, storage, confirm: async info => {
        showedDialog = true;
        const nameUse = info.createsLogin && heldForNewLogin ? await loginNameUse(api, id, login) : undefined;
        const passwordLogin = nameUse === 'available' ? login : undefined;
        const confirmed = await confirmChange(action, { ...info, passwordLogin, passwordWarning: passwordWarnings[nameUse] });
        if (confirmed) {
          confirmedSignIn = signIn && { ...signIn, nameUse };
          setStatus('save-status', '', 'waiting');
          resetLoginFollowup();
        }
        return confirmed;
      } };
      if (action === 'restore') {
        await restoreLastBackup(args);
        setStatus('save-status', 'Agent restored from the last backup.', 'success');
        return;
      }
      const playbook = validatePlaybook(draft);
      let newLogin;
      if (chosen === newLoginValue) {
        if (!loginNamePattern.test(newName)) throw new Error('Enter a valid new login name.');
        newLogin = newLoginFor(source, newName);
      }
      if (action === 'new') {
        const result = await createAgentWithPlaybook(playbook, { ...args, newLogin, templateId: id, name: newAgentName.value.trim() || playbook.name });
        const toolWarning = toolCredentialsWarning(result.missingToolHeaders, { created: true });
        const savedMessage = `Playbook saved and verified on ${result.name} (${shortId(result.id)}).`;
        setStatus('save-status', toolWarning ? `${savedMessage} ${toolWarning}` : savedMessage, 'success');
        await finishSignInSave({ agentId: result.id, api, createdLogin: result.createdLogin, signIn: confirmedSignIn });
        if (!referencedLogins(playbook).length) forgetCredential();
        return;
      }
      const { createdLogin } = await savePlaybook(playbook, { ...args, newLogin, replace: replacesPlaybook() });
      setStatus('save-status', 'Playbook saved and verified.', 'success');
      await finishSignInSave({ agentId: id, api, createdLogin, signIn: confirmedSignIn });
      if (!referencedLogins(playbook).length) forgetCredential();
    });
    await refreshAgents(true);
  } catch (error) {
    if (!/^(Save|Restore) cancelled\.$/.test(error.message)) setStatus('save-status', error.message, 'error');
  } finally {
    acting = false;
    updateControls();
    if (showedDialog) trigger?.focus();
  }
}

async function toggleRecording(action) {
  // A save result belongs to the playbook it saved, not to a discarded or new recording.
  if (action !== 'stop') {
    setStatus('save-status', '');
    resetLoginFollowup();
  }
  recordingAction = true;
  updateControls();
  try {
    const result = await chrome.runtime.sendMessage({ kind: `recorder.${action}` });
    if (!result?.ok) throw new Error(result?.error || 'Recorder did not respond.');
  } catch (error) {
    byId('recording-status').textContent = error.message;
  } finally {
    recordingAction = false;
    updateControls();
  }
}

async function controlRunner(action, playbook) {
  runnerAction = true;
  runnerError = '';
  renderRunner(runner);
  try {
    const pause = typedPause(byId('preview-pause').valueAsNumber);
    const result = await chrome.runtime.sendMessage({ kind: `runner.${action}`, ...(playbook ? { playbook, pause } : {}) });
    if (!result?.ok) throw new Error(result?.error || 'Runner did not respond.');
  } catch (error) {
    runnerError = error.message;
  } finally {
    runnerAction = false;
    renderRunner(runner);
  }
}

async function controlMeetLaunch(refresh = false, auto = false) {
  const link = meetLink;
  const agent = selectedRunAgent();
  if (launchAction || !link || (!refresh && !agent)) return;
  const trigger = byId(refresh ? 'meet-refresh' : 'meet-send');
  const source = meetingSource();
  const retry = meetEntry?.status === 'unknown';
  const confirmedIntent = meetEntry?.intent;
  launchAction = refresh ? 'refresh' : 'confirm';
  if (refresh) lastStatusRefresh = Date.now();
  setStatus('meet-launch-error', '', 'error');
  updateControls();
  try {
    if (!refresh) {
      const confirmed = await confirmChange(retry ? 'retry' : 'launch', { agentName: agentLabel(agent), meetingLink: link });
      if (!confirmed) return;
      launchAction = 'send';
      renderMeetLaunch();
    }
    const result = await chrome.runtime.sendMessage(refresh ? { kind: 'meet.launchStatus', link } :
      { kind: 'meet.launch', source, link, agentId: agent.AgentConfigID, confirmedIntent, retry });
    if (!result?.ok) setStatus('meet-launch-error', result?.error || 'Could not contact the extension.', 'error');
    else if (!refresh) statusChecks = 0;
  } catch {
    setStatus('meet-launch-error', 'Could not contact the extension. Check the current status before sending again.', 'error');
  } finally {
    launchAction = '';
    updateControls();
    if (!auto) (trigger.disabled || trigger.hidden ? byId('meet-step-send') : trigger).focus();
  }
}

async function setupRunAgent() {
  const id = runAgent.value;
  if (!id || acting) return;
  acting = true;
  setStatus('setup-run-status', '', 'waiting');
  updateControls();
  let showedDialog = false;
  try {
    const saved = await navigator.locks.request(`mia-agent:${id}`, async () => removeMyBrowserSetup({
      id, api: await client(), storage, confirm: info => {
        showedDialog = true;
        return confirmChange('setup', info);
      }
    }));
    agents = agents.map(config => config.AgentConfigID === id ? saved : config);
    setStatus('setup-run-status', "Agent set up for MIA's browser.", 'success');
  } catch (error) {
    setStatus('setup-run-status', error.message === 'Setup cancelled.' ? '' : error.message, 'error');
  } finally {
    acting = false;
    renderSavedPlaybooks();
    if (showedDialog) (byId('setup-run-agent').hidden ? byId('meet-step-playbook') : byId('setup-run-agent')).focus();
  }
}

byId('options').addEventListener('click', openOptions);
for (const id of ['refresh', 'run-refresh']) byId(id).addEventListener('click', () => void refreshAgents());
byId('record').addEventListener('click', () => toggleRecording('start'));
for (const tab of modeTabs) tab.addEventListener('click', () => selectMode(tab));
byId('playbook-mode').addEventListener('keydown', event => {
  const current = modeTabs.indexOf(event.target);
  if (current < 0) return;
  const [runTab, recordTab] = modeTabs;
  const target = { ArrowLeft: modeTabs[1 - current], ArrowRight: modeTabs[1 - current], Home: runTab, End: recordTab }[event.key];
  if (!target) return;
  event.preventDefault();
  selectMode(target);
  target.focus();
});
byId('stop').addEventListener('click', () => toggleRecording('stop'));
byId('discard').addEventListener('click', () => toggleRecording('discard'));
runAgent.addEventListener('change', () => {
  runPlaybook.value = '';
  setStatus('setup-run-status', '');
  renderSavedPlaybooks();
});
runPlaybook.addEventListener('change', () => {
  editingStart = false;
  setStatus('start-url-status', '', 'neutral');
  updateControls();
});
startUrlInput.addEventListener('input', checkStartUrl);
startSave.addEventListener('click', () => void saveStartWebsite());
byId('start-edit').addEventListener('click', () => {
  editingStart = !editingStart;
  if (editingStart) openStep = 1;
  updateControls();
  if (editingStart) startUrlInput.focus();
});
meetSteps.forEach((step, index) => {
  const content = step.querySelector('.step-content');
  // Only fields hold a step open; a clicked button keeps focus but must let its step collapse.
  content.addEventListener('focusin', event => {
    focusedStep = event.target.matches('input, select, textarea') ? index : -1;
  });
  // Typing a valid link marks the step done; it collapses only once focus leaves the step.
  step.addEventListener('focusout', event => {
    if (focusedStep !== index || step.contains(event.relatedTarget)) return;
    focusedStep = -1;
    renderMeetSteps();
  });
  step.querySelector('.step-head .step-change')?.addEventListener('click', () => {
    openStep = content.hidden ? index : -1;
    focusedStep = -1;
    renderMeetSteps();
  });
});
byId('meet-here').addEventListener('click', () => {
  miaHere = meetLink;
  renderMeetSteps();
});
byId('preview').addEventListener('click', () => {
  if (previewIsActive()) return void controlRunner('stop');
  void controlRunner('start', { name: 'preview', description: '', steps });
});
byId('preview-continue').addEventListener('click', () => controlRunner('continue'));
// A typed pause is clamped to whole seconds from 0 to 10, so 25 means the longest pause, not none.
const typedPause = value => Number.isFinite(value) ? Math.min(10, Math.max(0, Math.round(value))) : 0;
byId('preview-pause').addEventListener('change', event => {
  const pause = typedPause(event.target.valueAsNumber);
  event.target.value = String(pause);
  void storage.set({ [previewPauseKey]: pause });
});
document.addEventListener('visibilitychange', refreshVisibleMeetStatus);
window.addEventListener('focus', refreshVisibleMeetStatus);
meetSource.addEventListener('change', () => {
  byId('meet-link-label').hidden = meetSource.value !== 'link';
  if (meetSource.value === 'link') meetLinkInput.focus();
  void updateMeetingTarget();
});
meetLinkInput.addEventListener('input', () => void updateMeetingTarget());
byId('meet-send').addEventListener('click', () => void controlMeetLaunch());
byId('meet-refresh').addEventListener('click', () => void controlMeetLaunch(true));
chrome.tabs.onUpdated.addListener((_id, changes) => { if (changes.url || changes.status) void refreshMeetingTabs(); });
chrome.tabs.onCreated.addListener(refreshMeetingTabs);
chrome.tabs.onRemoved.addListener(refreshMeetingTabs);
byId('setup-run-agent').addEventListener('click', setupRunAgent);
destination.addEventListener('change', () => { renderDestination(); renderLogins(); });
playbookName.addEventListener('input', () => {
  newAgentName.placeholder = savedName();
  updateControls();
});
selectAgent.addEventListener('change', renderLogins);
description.addEventListener('input', () => { descriptionWritten = true; updateControls(); });
byId('redraft').addEventListener('click', () => {
  if (!recording || recording.active) return;
  description.value = fitDescription(draftDescription(recording, { name: savedName() }));
  updateControls();
  descriptionWritten = false;
});
selectLogin.addEventListener('change', () => {
  loginTouched = true;
  renderNewLogin();
  renderReview();
  updateControls();
});
newLoginName.addEventListener('input', () => { loginTouched = true; renderReview(); updateControls(); });
// The Logins tab reports whether the password was saved, filled only, or not filled.
chrome.runtime.onMessage.addListener(message => {
  if (message?.kind !== 'login.prefilled' || !message.requestId || message.requestId !== passwordRequestId) return;
  const text = message.saved ? 'Password saved to the agent.' : message.reason === 'ambiguous-save' ?
    'Filled in. Click Save password on the Logins tab.' : message.ok ?
      'Filled in, but the save could not be confirmed. Check the Logins tab.' : 'Type the password on the Logins tab.';
  finishPasswordSave(text, message.saved ? 'success' : 'neutral');
});
// The fallback opens the saved agent's Logins tab for typing; it never hands over the recorded password.
byId('open-logins').addEventListener('click', async () => {
  const open = byId('open-logins');
  const name = open.dataset.loginName;
  // The saved agent, which differs from the chosen one when the save created a new agent.
  const agentId = open.dataset.agentId;
  if (!name || !agentId || passwordSavePending()) return;
  open.disabled = true;
  const result = await chrome.runtime.sendMessage({ kind: 'login.open', name, agentId }).catch(() => null);
  open.disabled = false;
  byId('password-status').hidden = false;
  setStatus('password-status', result?.ok ? 'Opened the Logins tab.'
    : 'Could not open the Logins tab. Open the agent’s Logins tab yourself.', result?.ok ? 'success' : 'error');
});
// Puts a wait in each gap between two steps that are not waits already, so adding twice does not double up.
const withWaitAfterEvery = (list, seconds) => list.flatMap((step, index) => {
  const next = list[index + 1];
  return next && step.type !== 'wait' && next.type !== 'wait' ? [step, { type: 'wait', seconds }] : [step];
});
// Enter in Seconds would submit the empty wait form and reload the panel, losing unsaved edits.
byId('wait-form').addEventListener('submit', event => event.preventDefault());
byId('add-wait').addEventListener('click', () => {
  const seconds = byId('wait-seconds').valueAsNumber;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 10) {
    setStatus('wait-status', 'Seconds must be a whole number from 1 to 10.', 'error');
    return;
  }
  const every = byId('wait-where').value === 'every';
  const next = every ? withWaitAfterEvery(steps, seconds) : [...steps, { type: 'wait', seconds }];
  if (next.length > maxSteps) {
    setStatus('wait-status', `Adding waits would make ${next.length} steps; the limit is ${maxSteps}.`, 'error');
    return;
  }
  const added = next.length - steps.length;
  steps = next;
  renderSteps();
  updateControls();
  setStatus('wait-status', added ? `Added ${added} Wait step${added === 1 ? '' : 's'}.`
    : 'No Wait steps added: every gap already has one.', added ? 'success' : 'neutral');
  if (!every) stepList.lastElementChild?.querySelector('input')?.focus();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  void runMutation(destination.value, event.submitter);
});
byId('restore').addEventListener('click', event => {
  if (!createsAgent()) void runMutation('restore', event.currentTarget);
});
let oldPlaybookExport;

async function renderOldPlaybooks() {
  const playbooks = (await storage.get(oldPlaybooksKey))[oldPlaybooksKey];
  const count = hasOldPlaybooks(playbooks) ? playbooks.length : 0;
  const state = oldPlaybookExport?.state;
  const downloaded = state === 'complete';
  byId('old-playbooks').hidden = !count;
  byId('old-playbooks-text').textContent = downloaded ? 'Downloaded. Remove them from the extension now?'
    : state === 'pending' ? 'Downloading playbooks…'
    : state === 'interrupted' ? 'Download did not finish. Try again.'
    : `${count} ${count === 1 ? 'playbook' : 'playbooks'} from an earlier version can't run in MIA's browser. ` +
      'Download them as a file before they are removed.';
  byId('old-download').hidden = byId('old-delete').hidden = downloaded;
  byId('old-download').disabled = byId('old-delete').disabled = state === 'pending';
  byId('old-remove').hidden = !downloaded;
  return count;
}

function waitForOldPlaybookDownload(id) {
  return new Promise(resolve => {
    const finish = state => {
      if (state !== 'complete' && state !== 'interrupted') return;
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(state);
    };
    const onChanged = change => {
      if (change.id === id) finish(change.state?.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    // A small file can finish before download() returns its ID.
    chrome.downloads.search({ id }).then(([item]) => finish(item?.state ?? 'interrupted'),
      () => finish('interrupted'));
  });
}

// Export playbook records without the separate retired settings or credential storage.
byId('old-download').addEventListener('click', async () => {
  if (oldPlaybookExport?.state === 'pending' || oldPlaybookExport?.state === 'complete') return;
  const attempt = oldPlaybookExport = { state: 'pending' };
  let url;
  try {
    await renderOldPlaybooks();
    const playbooks = (await storage.get(oldPlaybooksKey))[oldPlaybooksKey];
    if (attempt !== oldPlaybookExport || !hasOldPlaybooks(playbooks)) {
      attempt.state = 'interrupted';
      return;
    }
    const now = new Date();
    const day = new Date(now - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    const file = { exportedAt: now.toISOString(), version: chrome.runtime.getManifest().version, playbooks };
    url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    const id = await chrome.downloads.download({ url, filename: `browser-playbook-recorder-old-playbooks-${day}.json`, saveAs: true });
    attempt.state = Number.isInteger(id) ? await waitForOldPlaybookDownload(id) : 'interrupted';
  } catch {
    attempt.state = 'interrupted';
  } finally {
    if (url) URL.revokeObjectURL(url);
    await renderOldPlaybooks();
  }
});
byId('old-remove').addEventListener('click', () => {
  if (oldPlaybookExport?.state === 'complete') void storage.remove(oldPlaybooksKey);
});
byId('old-delete').addEventListener('click', async () => {
  const oldCount = await renderOldPlaybooks();
  if (oldCount && await confirmChange('old', { oldCount })) await storage.remove(oldPlaybooksKey);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[oldPlaybooksKey]) {
    oldPlaybookExport = undefined;
    void renderOldPlaybooks();
  }
  if (area === 'session' && changes.recording) renderRecording(changes.recording.newValue);
  if (area === 'session' && changes.runner) {
    runnerError = '';
    renderRunner(changes.runner.newValue);
  }
  if (area === 'local' && changes[keySetting]) void refreshAgents(true);
  if (area === 'local' && Object.keys(changes).some(key => key.startsWith('agent-backup:'))) void refreshBackups();
  if (area === 'local' && meetLink) {
    const key = launchKey(meetLink);
    if (changes[key]) {
      applyMeetingEntry(changes[key].newValue ?? null);
    }
  }
});

const initial = await chrome.storage.session.get(['recording', 'runner']);
byId('preview-pause').value = String(previewPause((await storage.get(previewPauseKey))[previewPauseKey]));
renderSavedPlaybooks();
void renderOldPlaybooks();
renderRecording(initial.recording);
renderRunner(initial.runner);
if (initial.recording?.active || previewIsActive()) selectMode(byId('show-record'));
renderDestination();
void refreshBackups();
void refreshAgents();
void refreshMeetingTabs();

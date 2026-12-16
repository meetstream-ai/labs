import { makeStep } from './lib/recorder.js';
import { clearCredential, credentialKey, keepCredential, loginNamePattern, logInsUrl, singleSignIn, takeCredential } from './lib/logins.js';
import { launchKey, meetingTabsQuery, refreshMeetingStatus, resolveMeeting, sendToMeeting } from './lib/meet-launch.js';
import { validatePlaybook, webUrl } from './core/playbook.js';
import { assertOutsideMeeting, cancelledOrFailed, isMeetingPage, navigationStop, pageActionInFlight, recentPageAction,
  previewPause, replay } from './lib/runner.js';
import { keySetting } from './lib/save-browser.js';
import { removeRetiredData, retiredCleanupRetry, retiredCleanupStatus } from './lib/retired-data.js';

const panel = chrome.runtime.getURL('panel.html');
const storage = chrome.storage.session;
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
let cleanupJob;
function cleanUp() {
  if (cleanupJob) return;
  cleanupJob = removeRetiredData({ local: chrome.storage.local, session: storage,
    alarms: chrome.alarms, indexedDB: globalThis.indexedDB }).then(complete => Promise.allSettled([
    storage.set({ [retiredCleanupStatus]: complete ? 'complete' : 'incomplete' }),
    complete ? chrome.alarms.clear(retiredCleanupRetry) : chrome.alarms.create(retiredCleanupRetry, { delayInMinutes: 1 })
  ])).finally(() => { cleanupJob = undefined; });
}
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'update' || reason === 'install') cleanUp();
});
chrome.runtime.onStartup.addListener(cleanUp);
storage.get(retiredCleanupStatus).then(stored => {
  if (stored[retiredCleanupStatus] !== 'complete') cleanUp();
}, cleanUp);

let queue = Promise.resolve();
function enqueue(action) {
  const task = queue.then(action);
  queue = task.catch(() => {});
  return task;
}

const getRecording = async () => (await storage.get('recording')).recording;
const store = recording => storage.set({ recording });
const runnerState = async () => (await storage.get('runner')).runner;
const publishRun = runner => storage.set({ runner });
let activeRun;

async function controlMeetLaunch(message) {
  const link = resolveMeeting({ kind: 'link', value: message.link }, []);
  const key = launchKey(link);
  const local = chrome.storage.local;
  const options = {
    link,
    read: async () => (await local.get(key))[key],
    write: entry => local.set({ [key]: entry })
  };
  await navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('A request for this meeting is already in progress.');
    options.apiKey = (await local.get(keySetting))[keySetting];
    if (message.kind === 'meet.launchStatus') return refreshMeetingStatus(options);
    if (link !== resolveMeeting(message.source, await chrome.tabs.query(meetingTabsQuery))) {
      throw new Error('The meeting changed. Review the new link before sending.');
    }
    return sendToMeeting({ ...options, agentId: message.agentId, confirmedIntent: message.confirmedIntent, retry: message.retry });
  });
}

// An interrupted worker cannot know whether its last action was delivered.
enqueue(async () => {
  const state = await runnerState();
  if (state?.status === 'running') {
    await publishRun(cancelledOrFailed(null, state.message, 'The browser interrupted replay.'));
  }
}).catch(() => {});

async function beginRun(run) {
  const task = { tabId: run.tabId, controller: new AbortController(), progress: run.progress };
  await publishRun({ status: 'running', message: run.progress ?? 'Starting…' });
  activeRun = task;
  const { signal } = task.controller;
  void replay(run, signal, state => {
    task.progress = state.message;
    return publishRun(state);
  }).then(result => enqueue(async () => {
    try {
      await publishRun(signal.aborted ? cancelledOrFailed(signal, task.progress, '') : result);
    } finally {
      activeRun = undefined;
    }
  })).catch(() => {});
}

// Preview replays the unsaved draft. One that opens its own website starts in a new tab.
async function startRun(playbook, pause) {
  if ((await getRecording())?.active) throw new Error('Stop the current recording first.');
  if (activeRun || (await runnerState())?.status === 'paused') throw new Error('Stop the current run first.');
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  assertOutsideMeeting(tab?.url, tab?.pendingUrl);
  validatePlaybook(playbook);
  if (playbook.steps[0].type === 'open') {
    const fresh = await chrome.tabs.create({ windowId: tab?.windowId, url: 'about:blank' });
    return beginRun({ tabId: fresh.id, playbook, index: 0, pause: previewPause(pause) });
  }
  if (!webUrl(tab?.url)) throw new Error('Open an HTTP or HTTPS page to run a playbook.');
  await beginRun({ tabId: tab.id, playbook, index: 0, pause: previewPause(pause) });
}

async function continueRun() {
  const state = await runnerState();
  if (activeRun || state?.status !== 'paused') throw new Error('No sign-in step is waiting.');
  const tab = await chrome.tabs.get(state.resume.tabId);
  assertOutsideMeeting(tab.url, tab.pendingUrl);
  await beginRun(state.resume);
}

async function stopRun(reason, tabId) {
  if (activeRun) {
    if (tabId === undefined || activeRun.tabId === tabId) activeRun.controller.abort(reason);
    return;
  }
  const state = await runnerState();
  if (state?.status !== 'paused' || (tabId !== undefined && state.resume.tabId !== tabId)) return;
  const controller = new AbortController();
  controller.abort(reason);
  await publishRun(cancelledOrFailed(controller.signal, state.resume.progress, ''));
}

const recorderAttachTimeout = 10_000;
const recorderFlushTimeout = 750;
let initialAttachment;
const reattachments = new Map();
// When the latest click was recorded, to pair it with a tab a page script opens (window.open).
let lastClickAt = 0;
const recordedTab = (recording, tabId) => recording.tabId === tabId ? recording.tab : undefined;

async function waitForRecorderPage(request, signal) {
  signal.throwIfAborted();
  let cancel;
  try {
    const interrupted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([request(), interrupted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function activate(recording, cancelled, documentId, attachment) {
  cancelled.throwIfAborted();
  const expiresAt = Date.now() + recorderAttachTimeout;
  const deadline = AbortSignal.timeout(recorderAttachTimeout);
  const controller = new AbortController();
  const cancel = () => controller.abort(cancelled.reason);
  const expire = () => controller.abort(deadline.reason);
  cancelled.addEventListener('abort', cancel, { once: true });
  deadline.addEventListener('abort', expire, { once: true });
  const { signal } = controller;
  try {
    const tab = await waitForRecorderPage(() => chrome.tabs.get(recording.tabId), signal);
    if (tab.windowId !== recording.windowId) throw new Error('The walkthrough tab moved to another window.');
    const target = { tabId: recording.tabId, ...(documentId ? { documentIds: [documentId] } : {}) };
    await waitForRecorderPage(() => chrome.scripting.executeScript({ target, files: ['content.js'], injectImmediately: true }),
      signal);
    const active = await waitForRecorderPage(() => {
      if (attachment) attachment.activationSent = true;
      return chrome.tabs.sendMessage(recording.tabId, { kind: 'recorder.activate', id: recording.id, expiresAt },
        documentId ? { documentId } : { frameId: 0 });
    }, signal);
    signal.throwIfAborted();
    if (!active) throw new Error('The recorder could not attach to this page.');
  } finally {
    cancelled.removeEventListener('abort', cancel);
    deadline.removeEventListener('abort', expire);
  }
}

function deactivate(recording, flush = true) {
  return chrome.tabs.sendMessage(recording.tabId, { kind: 'recorder.deactivate', id: recording.id, flush }, { frameId: 0 });
}

async function reattach(recording, documentId) {
  const { tabId } = recording;
  reattachments.get(tabId)?.controller.abort();
  const controller = new AbortController();
  const attachment = { controller, documentId, activationSent: false };
  reattachments.set(tabId, attachment);
  try {
    while (!controller.signal.aborted) {
      try {
        await activate(recording, controller.signal, documentId, attachment);
        return;
      } catch (error) {
        if (controller.signal.aborted || error?.name !== 'TimeoutError') throw error;
        const frame = await chrome.webNavigation.getFrame({ tabId: recording.tabId, frameId: 0 }).catch(() => null);
        if (frame?.documentId !== documentId) return;
      }
    }
  } catch {
    if (controller.signal.aborted) return;
    // A document can disappear before Chrome settles the injection or message.
    const frame = await chrome.webNavigation.getFrame({ tabId: recording.tabId, frameId: 0 }).catch(() => null);
    if (frame?.documentId !== documentId) return;
    await enqueue(async () => {
      const current = await getRecording();
      if (!controller.signal.aborted && current?.active && current.id === recording.id) {
        await stop(current, 'Recording stopped because the recorder could not attach to the page.');
      }
    });
  } finally {
    if (reattachments.get(tabId) === attachment) reattachments.delete(tabId);
  }
}

function append(recording, step, tab, passwordField) {
  const previous = recording.steps.at(-1);
  if (step.type === 'scroll' && previous?.type === 'scroll' &&
      JSON.stringify(previous.selectors) === JSON.stringify(step.selectors)) {
    recording.steps[recording.steps.length - 1] = step;
  } else {
    recording.steps.push(step);
  }
  if (step.type === 'change' && step.selectors?.some(parts => ['aria/Password', 'aria/Secret'].includes(parts[0]))) {
    tab.afterSecret = true;
  }
  if (step.type === 'change' && typeof passwordField === 'string') (recording.passwordFields ??= []).push(passwordField);
}

const expiryAlarm = 'credential-expiry';
const prefillTarget = 'prefillTarget';
const dashboard = 'https://app.meetstream.ai/';

async function forgetCredential() {
  await clearCredential(storage);
  await chrome.alarms.clear(expiryAlarm).catch(() => {});
}

// The panel asks only whether a captured password is still reachable; the value never leaves this worker.
async function heldCredential(recordingId) {
  const held = (await storage.get(credentialKey))[credentialKey];
  if (!held || !recordingId || held.recordingId !== recordingId) return { held: false, expired: false };
  const expired = !(held.expiresAt > Date.now());
  return { held: Boolean(held.password) && !expired, expired };
}

async function discard() {
  const recording = await getRecording();
  if (recording?.active) await stop(recording);
  await storage.remove(['recording', prefillTarget]);
  await forgetCredential();
}

// Open the agent's Logins tab and inject the prefill script, which asks for the credential once.
async function openLogins({ name, agentId, recordingId, ownerRecordingId, requestId }) {
  if (!loginNamePattern.test(name ?? '') || !/^[a-z0-9_-]+$/i.test(agentId ?? '')) throw new Error('Invalid login.');
  const tab = await enqueue(async () => {
    if (recordingId) {
      const recording = await getRecording();
      if (recording?.id !== recordingId || recording.active || ownerRecordingId !== recordingId) {
        throw new Error('The recording changed before the password could be handed over.');
      }
    }
    const opened = await chrome.tabs.create({ url: logInsUrl(agentId) });
    await storage.set({ [prefillTarget]: { tabId: opened.id, name, recordingId, ownerRecordingId, requestId } });
    return opened;
  });
  await waitForTabLoad(tab.id, 'The Logins tab did not load.');
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['prefill.js'] });
}

function waitForTabLoad(id, message) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(done);
      if (error) reject(error); else resolve();
    };
    const done = (tabId, change) => { if (tabId === id && change.status === 'complete') finish(); };
    const timer = setTimeout(() => finish(new Error(message)), 30_000);
    chrome.tabs.onUpdated.addListener(done);
    chrome.tabs.get(id).then(current => { if (current.status === 'complete') finish(); }, finish);
  });
}

async function start() {
  if ((await getRecording())?.active) throw new Error('Stop the current recording first.');
  if (activeRun || (await runnerState())?.status === 'paused') throw new Error('Stop the current run first.');
  await forgetCredential();
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const initial = makeStep({ type: 'navigate', url: tab?.url });
  if (!initial) throw new Error('Open an HTTP or HTTPS page to start recording.');
  const recording = {
    id: crypto.randomUUID(), active: true, title: 'MIA recording', steps: [initial],
    tabId: tab.id, tab: {}, windowId: tab.windowId,
    titles: tab.status === 'complete' && tab.title ? [tab.title] : []
  };
  const controller = new AbortController();
  initialAttachment = controller;
  try {
    await activate({ id: recording.id, tabId: tab.id, windowId: tab.windowId }, controller.signal);
    controller.signal.throwIfAborted();
    await store(recording);
  } catch (error) {
    void deactivate({ id: recording.id, tabId: tab.id }, false).catch(() => {});
    if (error?.name === 'TimeoutError') {
      throw new Error('The recorder could not attach to this page. Try again after it finishes loading.');
    }
    throw error;
  } finally {
    initialAttachment = undefined;
  }
}

async function stop(recording, notice, detachedTabId) {
  const { tabId, tab } = recording;
  const attachment = reattachments.get(tabId);
  attachment?.controller.abort();
  recording.active = false;
  const activationPending = attachment?.documentId === tab.documentId && attachment?.activationSent === false;
  let entries;
  try {
    entries = await waitForRecorderPage(async () => {
      const current = await chrome.tabs.get(tabId);
      return deactivate({ id: recording.id, tabId }, current.windowId === recording.windowId && tabId !== detachedTabId);
    }, AbortSignal.timeout(recorderFlushTimeout));
    entries ??= activationPending ? [] : undefined;
  } catch (error) {
    // A new document that never received Activate has no final changes to flush.
    entries = activationPending && /Receiving end does not exist/i.test(error?.message) ? [] : undefined;
  }
  const flushed = Array.isArray(entries);
  entries?.forEach(entry => {
    if (entry?.step) append(recording, entry.step, tab, entry.passwordField);
  });
  if (notice) recording.notice = notice;
  else if (!flushed) recording.notice = 'Recording stopped. Some final changes could not be saved.';
  // An incomplete recording may be missing a later password change, so discard its pending credential.
  if (!flushed || !(await storage.get(credentialKey))[credentialKey]?.username) {
    await forgetCredential();
  }
  delete recording.tabId;
  delete recording.tab;
  delete recording.windowId;
  delete recording.elsewhere;
  await store(recording);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const fromPanel = sender.url === panel;
  const fromTab = sender.tab && sender.frameId === 0;
  if (fromPanel && ['meet.launch', 'meet.launchStatus'].includes(message.kind)) {
    controlMeetLaunch(message).then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromPanel && ['runner.start', 'runner.stop', 'runner.continue'].includes(message.kind)) {
    enqueue(() => message.kind === 'runner.start' ? startRun(message.playbook, message.pause)
      : message.kind === 'runner.continue' ? continueRun() : stopRun('Stopped'))
      .then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromTab && sender.url?.startsWith(dashboard) && ['login.target', 'login.prefill', 'login.submit', 'login.prefilled'].includes(message.kind)) {
    enqueue(async () => {
      const target = (await storage.get(prefillTarget))[prefillTarget];
      if (target?.tabId !== sender.tab.id) return {};
      if (message.kind === 'login.target') return target.handedOff ? {} : { name: target.name, requestId: target.requestId };
      if (message.requestId !== target.requestId) return {};
      if (message.kind === 'login.prefilled') await storage.remove(prefillTarget);
      // A pending dashboard tab must only consume or clear the stopped capture the panel confirmed.
      const recording = await getRecording();
      if (!recording || recording.active || recording.id !== target.ownerRecordingId) return {};
      if (message.kind === 'login.prefilled') {
        const credential = (await storage.get(credentialKey))[credentialKey];
        if (!target.handedOff && credential?.recordingId === recording.id) await forgetCredential();
        return {};
      }
      if (recording.id !== target.recordingId) return {};
      if (message.kind === 'login.submit') {
        if (!target.expiresAt || target.expiresAt <= Date.now() || target.submitted) return {};
        await storage.set({ [prefillTarget]: { ...target, submitted: true } });
        return { ok: true, expiresAt: target.expiresAt };
      }
      if (target.handedOff) return {};
      if (!singleSignIn(recording)) return {};
      const pending = (await storage.get(credentialKey))[credentialKey];
      // The credential must come from the one password-typed field the recording holds.
      if (pending && (pending.recordingId !== recording.id || pending.field !== recording.passwordFields[0])) return {};
      const expiresAt = pending?.expiresAt;
      const credential = await takeCredential(storage);
      await forgetCredential();
      await storage.set({ [prefillTarget]: { ...target, handedOff: true, expiresAt: credential?.paired ? expiresAt : undefined } });
      if (credential?.paired) return { name: target.name, ...credential };
      return credential ? { name: target.name, paired: false } : { name: target.name };
    }).then(reply, () => reply({}));
    return true;
  }
  if ((!fromPanel || !['recorder.start', 'recorder.stop', 'recorder.discard', 'login.open', 'login.forget',
    'login.held'].includes(message.kind)) &&
      (!fromTab || !['recorder.step', 'recorder.secret'].includes(message.kind))) return;

  if (fromPanel && ['recorder.stop', 'recorder.discard'].includes(message.kind)) {
    initialAttachment?.abort(new Error('Recording stopped before the recorder could attach.'));
  }

  enqueue(async () => {
    if (message.kind === 'recorder.start') return start();
    if (message.kind === 'recorder.discard') return discard();
    if (message.kind === 'login.forget') return forgetCredential();
    if (message.kind === 'login.held') return heldCredential(message.recordingId);
    if (message.kind === 'login.open') return;
    const recording = await getRecording();
    if (!recording?.active) return;
    if (message.kind === 'recorder.stop') return stop(recording);
    const tab = recordedTab(recording, sender.tab.id);
    if (!tab || sender.tab.windowId !== recording.windowId || message.id !== recording.id) return;
    if (tab.documentId && sender.documentId !== tab.documentId) return;
    if (message.kind === 'recorder.secret') tab.afterSecret = true;
    else {
      append(recording, message.step, tab, message.passwordField);
      if (message.step?.type === 'click') lastClickAt = Date.now();
    }
    await store(recording);
  }).then(result => message.kind === 'login.open' ? openLogins(message) : result)
    .then(result => reply(message.kind === 'login.held' ? result : { ok: true }), error => reply({ error: error.message }));
  return true;
});

// Sign-in values arrive on a port so that no other extension page receives them.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'credential') return;
  const sender = port.sender;
  port.onMessage.addListener(message => {
    port.disconnect();
    if (!sender?.tab || sender.frameId !== 0) return;
    enqueue(async () => {
      const recording = await getRecording();
      if (!recording?.active || !recordedTab(recording, sender.tab.id) ||
          sender.tab.windowId !== recording.windowId || message?.id !== recording.id) return;
      // The capture stays in session storage until it expires or the dashboard prefill takes it.
      await keepCredential(storage, message);
      await chrome.alarms.create(expiryAlarm, { delayInMinutes: 10 });
    }).catch(() => {});
  });
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === expiryAlarm) enqueue(forgetCredential).catch(() => {});
  if (alarm.name === retiredCleanupRetry) cleanUp();
});
// A restarted worker may have missed the alarm; expired values are removed on read too.
storage.get(credentialKey).then(value => {
  if (value[credentialKey]?.expiresAt <= Date.now()) enqueue(forgetCredential).catch(() => {});
}).catch(() => {});

function navigation(details, reinject) {
  if (details.frameId !== 0) return;
  const qualifiers = details.transitionQualifiers ?? [];
  // A Back reported while a replayed click is still in the page is judged once that click is known delivered or not.
  const inFlight = qualifiers.includes('forward_back') && !recentPageAction(details.tabId) && pageActionInFlight(details.tabId);
  if (inFlight) return void inFlight.then(() => navigation(details, reinject));
  // Script-initiated history.back() also arrives as typed | forward_back; allow it just after a replayed click or key.
  const pageBack = qualifiers.includes('forward_back') && !qualifiers.includes('from_address_bar') && recentPageAction(details.tabId);
  const userNavigation = !pageBack && (qualifiers.includes('from_address_bar') || qualifiers.includes('forward_back') ||
    ['typed', 'auto_bookmark', 'generated', 'reload'].includes(details.transitionType));
  if (userNavigation && activeRun?.tabId === details.tabId) activeRun.controller.abort(navigationStop);
  enqueue(async () => {
    if (userNavigation) await stopRun(navigationStop, details.tabId);
    const recording = await getRecording();
    const tab = recording?.active && recordedTab(recording, details.tabId);
    if (!tab) return;
    const tracked = await chrome.tabs.get(details.tabId).catch(() => null);
    if (tracked?.windowId !== recording.windowId) return;
    const step = makeStep({ type: 'navigate', url: details.url, afterSecret: tab.afterSecret });
    if (!step || isMeetingPage(details.url)) {
      return stop(recording, 'Recording stopped on a page Chrome does not allow the extension to record.');
    }
    if (reinject) {
      if (tab.documentId === details.documentId) return;
      tab.documentId = details.documentId;
      tab.afterSecret = false;
    }
    // A click often scrolls its target into view, so look past trailing scrolls for the step that navigated.
    let at = recording.steps.length - 1;
    while (recording.steps[at]?.type === 'scroll') at--;
    const previous = recording.steps[at];
    const followsClick = !reinject || qualifiers.includes('client_redirect');
    const continuesChain = followsClick && previous?.fromClick === true;
    const trigger = continuesChain ? recording.steps[at - 1] : previous;
    const directNavigation = details.transitionType === 'reload' ||
      qualifiers.includes('forward_back') || qualifiers.includes('from_address_bar');
    if (!directNavigation && trigger?.type === 'click' && (followsClick || details.transitionType === 'link')) {
      trigger.assertedEvents = [{ type: 'navigation', url: step.url }];
      step.fromClick = true;
      // Keep the final destination of consecutive updates and redirects from this click.
      if (continuesChain) recording.steps.splice(at, 1);
    }
    if (!directNavigation && details.transitionType === 'form_submit') {
      const submit = previous?.type === 'keyUp' && previous.key === 'Enter' ? recording.steps.at(-2) : previous;
      if (submit?.type === 'click' || (submit?.type === 'keyDown' && submit.key === 'Enter')) {
        submit.assertedEvents = [{ type: 'navigation', url: step.url }];
        step.fromSubmit = true;
      }
    }
    append(recording, step, tab);
    await store(recording);
    // Commit the navigation in order, but let Stop and later commits proceed during attachment.
    if (reinject) void reattach({ id: recording.id, tabId: details.tabId, windowId: recording.windowId }, details.documentId);
  }).catch(() => {});
}

chrome.webNavigation.onCommitted.addListener(details => navigation(details, true));
chrome.webNavigation.onHistoryStateUpdated.addListener(details => navigation(details, false));
chrome.webNavigation.onReferenceFragmentUpdated.addListener(details => navigation(details, false));

// MIA's browser has one tab. Content saves a link that opens a new tab as opening its page; a tab a page
// script opens (window.open) is paired here with the click just before it.
// shortcut: a tab event that arrives before its click message is missed, so that click replays as a plain click.
chrome.webNavigation.onCreatedNavigationTarget.addListener(details => {
  if (details.sourceFrameId !== 0) return;
  enqueue(async () => {
    const recording = await getRecording();
    const tab = recording?.active && recordedTab(recording, details.sourceTabId);
    if (!tab || Date.now() - lastClickAt > 2_000) return;
    let at = recording.steps.length - 1;
    while (recording.steps[at]?.type === 'scroll') at--;
    const click = recording.steps[at];
    if (click?.type !== 'click' || click.opensTab) return;
    const page = !isMeetingPage(details.url) && makeStep({ type: 'navigate', url: details.url, afterSecret: tab.afterSecret });
    if (page) recording.steps[at] = page;
    else click.opensTab = true;
    lastClickAt = 0;
    await store(recording);
  }).catch(() => {});
});

// Actions in other tabs are not recorded; the panel says so while another tab is in front.
async function checkRecordedTabInFront() {
  const recording = await getRecording();
  if (!recording?.active) return;
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const elsewhere = Boolean(front) && front.id !== recording.tabId;
  if (elsewhere === Boolean(recording.elsewhere)) return;
  recording.elsewhere = elsewhere;
  await store(recording);
}
chrome.tabs.onActivated.addListener(() => enqueue(checkRecordedTabInFront).catch(() => {}));
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) enqueue(checkRecordedTabInFront).catch(() => {});
});

chrome.tabs.onDetached.addListener(tabId => {
  enqueue(async () => {
    await stopRun('The walkthrough tab moved to another window.', tabId);
    const recording = await getRecording();
    if (!recording?.active || !recordedTab(recording, tabId)) return;
    await stop(recording, 'Recording stopped because the recorded tab moved to another window.', tabId);
  }).catch(() => {});
});
// Page titles after load feed the drafted playbook description.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== 'complete' || !tab.title) return;
  enqueue(async () => {
    const recording = await getRecording();
    if (!recording?.active || !recordedTab(recording, tabId) || recording.windowId !== tab.windowId ||
        recording.titles?.at(-1) === tab.title) return;
    (recording.titles ??= []).push(tab.title);
    await store(recording);
  }).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => {
  enqueue(async () => {
    await stopRun('The replay tab closed.', tabId);
    const recording = await getRecording();
    if (recording?.active && recordedTab(recording, tabId)) await stop(recording, 'Recording tab closed.');
  }).catch(() => {});
});

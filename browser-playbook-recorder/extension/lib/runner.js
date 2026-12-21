import { webUrl } from '../core/playbook.js';

const timeout = 5_000;
const targetTimeout = 15_000;
const stepTimeouts = { open: 30_000, click: targetTimeout, type: targetTimeout };
const loginPrompt = 'Sign in on the page, then choose Continue';
// A local Preview setting only: whole seconds to wait between steps, 0 to 10; anything else is 0.
export const previewPauseKey = 'previewPause';
export const previewPause = value => Number.isInteger(value) && value >= 0 && value <= 10 ? value : 0;
export const navigationStop = 'Stopped: the Preview tab navigated away during playbook replay.';
// A page's own history.back() right after a replayed click or key press is not the user navigating away.
const pageActions = new Map();
export const recentPageAction = tabId => Date.now() - (pageActions.get(tabId) ?? -Infinity) < 3_000;
const markPageAction = (step, tabId) => { if (['click', 'key'].includes(step.type)) pageActions.set(tabId, Date.now()); };
// A click or key still running in the page; a Back reported meanwhile waits to learn whether it was delivered.
const actionsInFlight = new Map();
export const pageActionInFlight = tabId => actionsInFlight.get(tabId);
async function trackPageAction(step, tabId, inject) {
  if (!['click', 'key'].includes(step.type)) return inject();
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  actionsInFlight.set(tabId, settled);
  let results;
  try {
    return results = await inject();
  } finally {
    if (results?.[0]?.result === 'done') markPageAction(step, tabId);
    if (actionsInFlight.get(tabId) === settled) actionsInFlight.delete(tabId);
    settle();
  }
}

export function assertOutsideMeeting(...urls) {
  if (urls.some(isMeetingPage)) {
    throw new Error('Switch to the tab you want to share, not the meeting tab.');
  }
}

export function isMeetingPage(value) {
  const url = webUrl(value);
  if (url?.protocol !== 'https:') return false;
  return ['meet.google.com', 'teams.microsoft.com', 'teams.live.com'].includes(url.hostname) ||
    /^(?:[a-z0-9-]+\.)?zoom\.us$/.test(url.hostname) && /^\/(?:j|wc)\//.test(url.pathname);
}

function stepLabel(step) {
  switch (step.type) {
    case 'open': return 'Open ' + step.url;
    case 'click': return 'Click ' + (step.text ?? step.selector);
    case 'type': return 'Type in ' + (step.target ?? step.selector);
    case 'scroll': return 'Scroll ' + step.direction;
    case 'key': return 'Press ' + step.keys;
    case 'wait_for': return 'Wait for ' + (step.text ?? step.selector);
    case 'wait': return 'Wait ' + step.seconds + ' s';
    case 'login': return 'Log in to ' + step.name;
  }
}

// Preview replays an unsaved draft in one tab; a sign-in step pauses until the user chooses Continue.
export async function replay(run, signal, publish) {
  const { tabId, playbook } = run;
  const pause = previewPause(run.pause);
  const total = playbook.steps.length;
  let progress = run.progress;
  const state = (status, message) => ({ status, message });
  try {
    // Continue after a sign-in step keeps the pause that step would have had before the next one.
    if (run.pauseFirst && pause) await wait(pause * 1_000, signal);
    for (let index = run.index; index < total; index++) {
      signal.throwIfAborted();
      const step = playbook.steps[index];
      progress = 'Step ' + (index + 1) + ' of ' + total + ': ' + stepLabel(step);
      await publish(state('running', progress));
      signal.throwIfAborted();
      // A login looks past wait steps for the page action that shows sign-in is already done.
      const following = playbook.steps.slice(index + 1);
      const next = step.type === 'login' ? following.find(item => item.type !== 'wait') ?? null
        : step.type === 'key' ? following[0] ?? null : null;
      // A wait step only pauses, with no page action; Stop ends it at once.
      if (step.type === 'wait') await wait(step.seconds * 1_000, signal);
      else if (await replayStep(tabId, step, next, signal) === 'pause') {
        signal.throwIfAborted();
        return { ...state('paused', loginPrompt),
          resume: { tabId, playbook, index: index + 1, progress, pause, pauseFirst: index < total - 1 } };
      }
      // The pause sits between steps, outside each step's timeout; Stop ends it at once.
      if (pause && index < total - 1) await wait(pause * 1_000, signal);
    }
    return state('finished', 'Finished');
  } catch (error) {
    return cancelledOrFailed(signal, progress, error.message);
  }
}

export function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function cancelledOrFailed(signal, progress, reason) {
  if (signal?.reason === 'Stopped' || signal?.reason === navigationStop) return { status: 'stopped', message: signal.reason };
  return { status: 'failed', message: [progress, signal?.reason || reason].filter(Boolean).join(' — ') };
}

async function poll(deadline, signal, attempt) {
  do {
    signal.throwIfAborted();
    const result = await attempt();
    if (result !== 'pending') return result;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  } while (Date.now() < deadline);
  signal.throwIfAborted();
  return 'pending';
}

async function replayTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new Error('The replay tab closed.');
  });
  assertOutsideMeeting(tab.url, tab.pendingUrl);
  return tab;
}

async function replayStep(tabId, step, next, signal) {
  const stepTimeout = step.type === 'wait_for' ? step.timeout_ms ?? targetTimeout
    : stepTimeouts[step.type] ?? timeout;
  const deadline = Date.now() + stepTimeout;
  const frameOptions = { tabId, frameId: 0 };
  const login = step.type === 'login';
  let before;
  if (step.type === 'open') {
    await replayTab(tabId);
    before = await chrome.webNavigation.getFrame(frameOptions);
    assertOutsideMeeting(before?.url, step.url);
    signal.throwIfAborted();
    await chrome.tabs.update(tabId, { url: step.url });
  }
  let framesTried = 0;
  const attempt = async () => {
    const tab = await replayTab(tabId);
    if (tab.pendingUrl) return 'pending';
    if (!webUrl(tab.url)) throw new Error('The tab is no longer on an HTTP or HTTPS page.');
    const frame = await chrome.webNavigation.getFrame(frameOptions);
    if (!frame || (before?.documentId === frame.documentId && before?.url === frame.url)) return 'pending';
    assertOutsideMeeting(frame.url);
    if (frame.errorOccurred) throw new Error('The page could not be opened.');
    signal.throwIfAborted();
    const target = { tabId, documentIds: [frame.documentId] };
    let injection;
    try {
      [injection] = await trackPageAction(step, tabId, () => chrome.scripting.executeScript({
        target, func: actOnPage, args: [step, next], injectImmediately: true
      }));
    } catch (error) {
      signal.throwIfAborted();
      const current = await chrome.webNavigation.getFrame(frameOptions);
      // If the browser never injected into this document, it is safe to try the next one.
      if (current?.documentId !== frame.documentId && /No (?:document|frame) with id/i.test(error.message)) {
        return 'pending';
      }
      throw new Error('The page could not complete the action.');
    }
    signal.throwIfAborted();
    // Embedded players and widgets live in child frames; try them one at a time so only one acts.
    if (injection?.result === 'pending' && frameSteps.has(step.type) && Date.now() - framesTried >= 500) {
      framesTried = Date.now();
      const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) ?? [];
      for (const child of frames) {
        if (child.frameId === 0 || child.errorOccurred || !webUrl(child.url)) continue;
        signal.throwIfAborted();
        const [probe] = await chrome.scripting.executeScript({
          target: { tabId, documentIds: [child.documentId] }, func: actOnPage, args: [step, next]
        }).catch(() => []);
        signal.throwIfAborted();
        if (probe?.result && probe.result !== 'pending') {
          injection = probe;
          break;
        }
      }
    }
    // Only a delivered action counts; a step still looking for its target does not excuse a user Back.
    if (injection?.result === 'done') markPageAction(step, tabId);
    if (injection?.result === 'http-error') throw new Error('The page returned an HTTP error.');
    if (injection?.result === 'invalid-selector') throw new Error('Invalid selector: ' + step.selector);
    if (injection?.result === 'missing-option') throw new Error(`Could not find the option "${step.text}" in that dropdown.`);
    if (!injection?.result) {
      if (login) return 'pause';
      throw new Error('The page could not complete the action.');
    }
    return injection.result;
  };
  const result = await poll(deadline, signal, attempt);
  if (login && ['pause', 'pending'].includes(result)) return 'pause';
  if (result !== 'pending') return result;
  throw new Error((await explainTimeout(tabId, step, stepTimeout)).message);
}

const frameSteps = new Set(['click', 'type', 'wait_for']);

// Turns a timeout into the most useful reason found in any frame of the page.
async function explainTimeout(tabId, step, ms) {
  const seconds = +(ms / 1000).toFixed(1);
  if (step.type === 'open') return { message: `The page did not finish loading within ${seconds} seconds.` };
  if (!frameSteps.has(step.type)) {
    return { message: 'The page or target did not become ready before the timeout.' };
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, func: diagnoseOnPage, args: [step]
  }).catch(() => []);
  const states = results.map(item => item?.result);
  const label = step.selector ? `the element "${step.selector}"` : `"${step.type === 'type' ? step.target : step.text}"`;
  if (states.includes('loading')) return { message: `The page was still loading after ${seconds} seconds.` };
  if (states.includes('disabled')) return { message: `Found ${label}, but it stayed disabled for ${seconds} seconds.` };
  if (states.includes('visible')) return { message: `Found ${label}, but the page did not accept the action.` };
  if (states.includes('hidden')) {
    return { message: `Found ${label}, but it stayed hidden. It may only appear after a hover, an open menu or more scrolling.` };
  }
  return {
    message: `Could not find ${label} on this page after ${seconds} seconds. The page may have changed; edit or re-record this step.` };
}

// Runs in each frame. Self-contained: classifies the step's target as missing, hidden, disabled or visible.
function diagnoseOnPage(step) {
  if (document.readyState === 'loading') return 'loading';
  const normalize = value => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const deepAll = (selector, root = document, found = []) => {
    found.push(...root.querySelectorAll(selector));
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) deepAll(selector, host.shadowRoot, found);
    return found;
  };
  const visible = node => {
    const { width, height } = node.getBoundingClientRect();
    return width > 0 && height > 0 && !['hidden', 'collapse'].includes(getComputedStyle(node).visibility);
  };
  let matches;
  try {
    if (step.selector) matches = deepAll(step.selector);
    else {
      const wanted = normalize(step.type === 'type' ? step.target : step.text);
      matches = deepAll('*').filter(element => {
        const names = [element.getAttribute('aria-label'), element.getAttribute('placeholder'),
          element.getAttribute('title'), element.getAttribute('alt'), ...Array.from(element.labels ?? [], label => label.textContent)];
        if (names.some(name => normalize(name) === wanted)) return true;
        const own = Array.from(element.childNodes, child => child.nodeType === Node.TEXT_NODE ? child.textContent : '').join(' ');
        if (Boolean(wanted) && normalize(own).includes(wanted)) return true;
        // Text split across child elements ("Speed" + "1×"), as the runner matches it; leaf-most matches only.
        const spaced = normalize(Array.from(element.children, child => child.textContent).join(' '));
        return Boolean(wanted) && element.children.length > 1 && spaced.includes(wanted) &&
          !Array.from(element.children).some(child => normalize(child.textContent).includes(wanted));
      });
    }
  } catch {
    return 'missing';
  }
  const shown = matches.filter(visible);
  if (!matches.length) return 'missing';
  if (!shown.length) return 'hidden';
  return shown.every(element => element.matches(':disabled, [aria-disabled="true"]')) ? 'disabled' : 'visible';
}

// Runs in the main frame's isolated world. Return pending only before delivering an action.
function actOnPage(step, next) {
  if (document.readyState === 'loading') return 'pending';
  function visible(node) {
    const { width, height } = node.getBoundingClientRect();
    return node.isConnected && width > 0 && height > 0 &&
      !['hidden', 'collapse'].includes(getComputedStyle(node).visibility);
  }
  const suitable = node => !node.matches('script, style, head, input[type=password]');
  // gap ' ' separates child elements, matching recorded innerText such as "Speed 1×" built from <span>Speed</span><span>1×</span>.
  const textOf = (node, gap = '') => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node instanceof Element && !suitable(node)) return '';
    if (node.matches?.('textarea, select, input:not([type=checkbox], [type=image], [type=radio])')) return node.value;
    return Array.from(node.childNodes, child => textOf(child, gap)).join(gap) + (node.shadowRoot ? gap + textOf(node.shadowRoot, gap) : '');
  };
  const collapse = value => value.replace(/\s+/g, ' ').trim();
  const hasText = (element, text) => textOf(element).includes(text) || collapse(textOf(element, ' ')).includes(collapse(text));
  function* byText(scope, text) {
    let hasMatch = false;
    for (const child of (scope.shadowRoot ?? scope).children) {
      if (!suitable(child)) continue;
      for (const match of byText(child, text)) {
        hasMatch = true;
        yield match;
      }
    }
    if (!hasMatch && scope instanceof Element && hasText(scope, text)) yield scope;
  }
  // Web components (video players, design systems) keep controls in open shadow roots.
  function deepAll(selector, root = document, found = []) {
    found.push(...root.querySelectorAll(selector));
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) deepAll(selector, host.shadowRoot, found);
    return found;
  }
  const normalize = value => value?.trim().replace(/\s+/g, ' ').toLowerCase();
  function accessibleNames(element) {
    const named = element.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => element.getRootNode().getElementById?.(id)?.textContent ?? '').join(' ');
    return [element.getAttribute('aria-label'), named, ...Array.from(element.labels ?? [], label => label.textContent)];
  }
  function namedField(label) {
    const expected = normalize(label);
    return deepAll('input, textarea, [contenteditable="true"]').find(field => {
      if (!visible(field) || field.disabled) return false;
      return [...accessibleNames(field), field.getAttribute('placeholder')].some(value => normalize(value) === expected);
    });
  }
  function visibleTarget(action) {
    // Responsive sites often keep a hidden copy (e.g. desktop vs mobile nav); use the visible match.
    if (action.selector) return deepAll(action.selector).find(visible);
    if (action.type === 'type') return namedField(action.target);
    for (const target of byText(document, action.text)) if (visible(target)) return target;
    const expected = normalize(action.text);
    const candidates = '[aria-label], [aria-labelledby], button, input:is([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])';
    return deepAll(candidates).find(target => visible(target) &&
      (action.type === 'wait_for' || !target.matches(':disabled')) &&
      accessibleNames(target).some(value => normalize(value) === expected));
  }
  function typeValue(field, value) {
    if (field.isContentEditable) field.textContent = value;
    else {
      const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
    }
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  function finishTyping(field) {
    field.dispatchEvent(new Event('change', { bubbles: true }));
    if (step.submit) {
      if (!visible(field) || field.matches(':disabled')) throw new Error('The field changed while typing.');
      pressKeys('Enter', field);
    }
    return 'done';
  }
  function focusField(field) {
    field.focus();
    return field.isConnected;
  }
  // Synthetic keys do not move a native dropdown, so move it the way Chrome does for a closed one:
  // Home/End/arrows skip disabled options, and change fires on Enter or after the last of these keys.
  function chooseByKey(field, key, following) {
    const started = globalThis.playbookSelectStart ??= new WeakMap();
    const enabled = [...field.options].filter(option => !option.matches(':disabled'));
    const at = enabled.indexOf(field.options[field.selectedIndex]);
    const moves = { Home: 0, End: enabled.length - 1, ArrowDown: Math.min(at + 1, enabled.length - 1), ArrowUp: Math.max(at - 1, 0) };
    if (Object.hasOwn(moves, key) && enabled.length) {
      if (!started.has(field)) started.set(field, field.selectedIndex);
      field.selectedIndex = enabled[moves[key]].index;
    }
    const more = following?.type === 'key' && Object.hasOwn(moves, following.keys);
    if (started.has(field) && (key === 'Enter' || !more)) {
      const changed = started.get(field) !== field.selectedIndex;
      started.delete(field);
      if (changed) {
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }
  // shortcut: synthetic events are ignored by sites that require trusted input, move to chrome.debugger if that happens.
  function pressKeys(keys, target = document.activeElement ?? document.body) {
    const parts = keys.split('+');
    const aliases = { Ctrl: 'Control', Cmd: 'Meta', Plus: '+', Space: ' ' };
    const key = aliases[parts.at(-1)] ?? parts.at(-1);
    const held = new Set(parts.slice(0, -1).map(part => aliases[part] ?? part));
    const event = (type, pressed) => target.dispatchEvent(new KeyboardEvent(type, {
      key: pressed, bubbles: true, cancelable: true, composed: true,
      ctrlKey: held.has('Control'), metaKey: held.has('Meta'), shiftKey: held.has('Shift'), altKey: held.has('Alt')
    }));
    for (const modifier of held) event('keydown', modifier);
    const allowed = event('keydown', key);
    if (allowed && !held.size && (key === 'Enter' || key === ' ')) {
      const isEnter = key === 'Enter';
      if (target.matches('button, input:is([type=button], [type=submit], [type=reset])') ||
          (isEnter && target.matches('a[href]'))) target.click();
      else if (isEnter && target.matches('input') && target.form) {
        const submitter = [...target.form.elements].find(item => item.type === 'submit');
        if (submitter) submitter.click();
        else target.form.requestSubmit();
      }
    }
    event('keyup', key);
    for (const modifier of [...held].reverse()) {
      held.delete(modifier);
      event('keyup', modifier);
    }
    // Whether the page let the key's default action happen.
    return allowed;
  }

  let target;
  if (['click', 'type', 'wait_for'].includes(step.type)) {
    try {
      target = visibleTarget(step);
    } catch (error) {
      if (step.selector && error.name === 'SyntaxError') return 'invalid-selector';
      throw error;
    }
    if (!target && step.type === 'click' && /^\d{1,2}(:\d{2}){1,2}$/.test(step.text?.trim() ?? '')) {
      // A click on a video timeline records only the hover time ("0:39"); seek the page's video there instead.
      const media = deepAll('video, audio');
      const player = media.find(item => item.readyState > 0) ?? media[0];
      if (player) {
        player.currentTime = step.text.trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
        return 'done';
      }
    }
    // shortcut: replayed clicks are not user gestures, so a page never enters fullscreen; its "Exit" step is a no-op.
    // Likewise Chrome may refuse to start unmuted playback, so "Pause" with nothing playing is already done.
    if (!target && step.type === 'click' && (
      (/^exit full ?screen$/i.test(step.text?.trim() ?? '') && !document.fullscreenElement) ||
      (/^pause$/i.test(step.text?.trim() ?? '') && deepAll('video, audio').every(media => media.paused)))) {
      return 'done';
    }
    if (!target) return 'pending';
  }

  switch (step.type) {
    case 'open': {
      const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
      if (status && (status < 200 || status >= 300)) return 'http-error';
      break;
    }
    case 'click':
    case 'wait_for': {
      if (step.type === 'wait_for') break;
      if (target.matches(':disabled')) return 'pending';
      target.scrollIntoView({ block: 'center', inline: 'center' });
      target.focus?.({ preventScroll: true });
      if (!visible(target) || target.matches(':disabled')) return 'pending';
      // Keep playbook replay in its tab: links that would open a new tab open here.
      const link = target.closest?.('a[href]');
      const opensElsewhere = link && !['', '_self', '_parent', '_top'].includes(
        (link.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? '').toLowerCase());
      const original = link?.getAttribute('target');
      if (opensElsewhere) link.target = '_self';
      try {
        if (typeof target.click === 'function') target.click();
        else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      } finally {
        if (opensElsewhere) {
          if (original === null) link.removeAttribute('target');
          else link.setAttribute('target', original);
        }
      }
      return 'done';
    }
    case 'type': {
      const field = target;
      if (field instanceof HTMLSelectElement) {
        // A dropdown choice: the option's visible label, else its value.
        if (field.matches(':disabled') || !field.options.length) return 'pending';
        const options = [...field.options];
        const option = options.find(item => item.label.trim() === step.text.trim()) ??
          options.find(item => item.value === step.text);
        if (!option) return 'missing-option';
        field.scrollIntoView({ block: 'center', inline: 'center' });
        field.focus?.({ preventScroll: true });
        field.selectedIndex = option.index;
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return 'done';
      }
      if (field.matches(':disabled, [readonly]')) return 'pending';
      if (field.matches('input[type=password]')) throw new Error('Sign in manually.');
      if (!focusField(field)) return 'pending';
      typeValue(field, step.text);
      return finishTyping(field);
    }
    case 'scroll': {
      const { direction, amount = 'page' } = step;
      if (direction === 'top' || direction === 'bottom') {
        window.scrollTo(0, direction === 'top' ? 0 : document.documentElement.scrollHeight);
      } else {
        const pixels = { line: 40, half: innerHeight / 2, page: innerHeight };
        window.scrollBy(0, direction === 'down' ? pixels[amount] : -pixels[amount]);
      }
      break;
    }
    case 'key': {
      const field = document.activeElement;
      // A page that cancels the key handles it itself, so the dropdown is not moved a second time.
      const allowed = pressKeys(step.keys);
      if (allowed && field instanceof HTMLSelectElement && !field.multiple && document.activeElement === field) {
        chooseByKey(field, step.keys, next);
      }
      break;
    }
    case 'login': {
      // The user signs in by hand; playbook replay waits for Continue.
      if (Array.from(document.querySelectorAll('input[type=password]')).some(visible)) return 'pause';
      try {
        if (['click', 'type', 'wait_for'].includes(next?.type) && visibleTarget(next)) return 'done';
      } catch {
        // Leave an invalid selector's failure to the step that uses it.
      }
      return 'pending';
    }
  }
  return 'done';
}

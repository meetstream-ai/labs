import { maxSteps, validatePlaybook, webUrl } from './playbook.js';

const secretField = /pass(word|code)?|pwd|secret|token|api.?key|(?:^|[^a-z0-9])(?:t?otp[a-z0-9]*|pin(?:code|number|input|field|entry|value|digit|[0-9])*|(?:cvv|cvc|csc)[0-9]*|one[-_ ]?time(?:[-_ ]?code)?|card[-_ ]?(?:number|code|security)|(?:security|verification)[-_ ]?code|[a-z]*(?:otp|pin)|(?:mfa|2fa|auth|sms|login|access|verify)[-_ ]?code|digit[-_ ]?code)(?=$|[^a-z0-9])|(?:^|[#/"'=])code(?=$|["'\]])/i;
const splitIdentifier = value => value.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
const hasSecretSelector = step => selectors(step).some(selector => secretField.test(splitIdentifier(selector)));
// Only sign-in passwords may become a login step; card codes and OTPs keep the secret error.
const passwordField = /pass(word|code)?|pwd|secret|token|api.?key/i;
const userField = /user(?:name|.?id)?|e.?mail|login|account/i;
const submitField = /submit|sign[\s_-]*in|log[\s_-]*in|continue|next/i;
const supported = new Set([
  'navigate', 'click', 'change', 'keyDown', 'keyUp', 'scroll', 'waitForElement',
  'waitForExpression', 'setViewport', 'hover', 'doubleClick', 'close', 'custom'
]);
const modifiers = new Set(['Alt', 'Control', 'Meta', 'Shift']);

function selectors(step) {
  return Array.isArray(step?.selectors) ? step.selectors.flat().filter(value => typeof value === 'string') : [];
}

function label(step) {
  return selectors(step).map(value => {
    if (value.startsWith('aria/')) return value.slice(5).replace(/\[role=[^\]]*\]\s*$/, '').trim();
    if (value.startsWith('text/')) return value.slice(5).trim();
    return '';
  }).find(Boolean);
}

function css(step) {
  return step?.selectors?.find?.(parts => Array.isArray(parts) && parts.length === 1 &&
    typeof parts[0] === 'string' && parts[0].trim() && !/^(aria|text|xpath|pierce)\//i.test(parts[0]))?.[0];
}

function topFrame(step) {
  return (step.target === undefined || step.target === 'main') &&
    (step.frame === undefined || (Array.isArray(step.frame) && step.frame.length === 0));
}

const selectTag = /(?:^|[\s>/])select(?=$|[\s#.\[:/])/i;

function canType(step) {
  return step?.type === 'change' && topFrame(step) &&
    !selectors(step).some(value => selectTag.test(value) || /\[role=["']?(?:combobox|listbox)\b/i.test(value));
}

// A native <select> (its CSS selector names the tag) replays as a type step whose text is the chosen option.
function nativeSelect(step) {
  return step?.type === 'change' && topFrame(step) && selectTag.test(css(step) ?? '');
}

export const dropdownWarning = "MIA's browser has not been verified choosing dropdown options; test it with Preview in this browser first.";
const openingDropdown = 'Opening the dropdown is part of choosing the option.';
export const dropdownFallbackWarning = `Saved as a type step to stay within ${maxSteps} steps. MIA's browser cannot choose this dropdown option, but Preview can still choose it in this browser when no other option has the same label.`;
const maxDropdownArrows = 30;
// A click found only by its place in the page (an icon-only button with no label or class) has nothing MIA's browser can match.
// A :nth-of-type position in the selector itself, not inside a quoted attribute value or escaped text.
export const positionalSelector = selector => typeof selector === 'string' &&
  selector.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\./g, '').includes(':nth-of-type(');
export const newTabWarning = "This link opened a new tab. MIA's browser has one tab; re-record it so it opens in the same tab.";
export const playerControlWarning = "This is the video player's built-in control. MIA's browser can't click it; remove this step or re-record without it.";
export const positionWarning = "Warning: this click is saved only by its position on the page, so MIA's browser may not find it. Test it with Preview, or re-record it.";

function navigations(step) {
  return Array.isArray(step?.assertedEvents)
    ? step.assertedEvents.filter(event => event?.type === 'navigation')
    : [];
}

function onlyFocuses(click, change) {
  const selector = css(click);
  return click?.type === 'click' && click.redacted !== true && click.textEntry === true && selector && !navigations(click).length &&
    canType(change) && typeof change.value === 'string' && css(change) === selector;
}

export function stripSecrets(steps, loginName) {
  const secrets = new Set(steps.filter(step => step?.redacted === true ||
    (step?.type === 'change' && hasSecretSelector(step)))
    .map(step => step.value).filter(value => typeof value === 'string' && value.length));
  const replacements = new Map();

  steps.forEach((step, index) => {
    if (step?.type !== 'change' || step.redacted === true || !hasSecretSelector(step)) return;

    const username = steps[index - 1];
    const submit = steps[index + 1];
    const submitClick = submit?.type === 'click' && submit.redacted !== true &&
      (selectors(submit).some(selector => submitField.test(selector)) || navigations(submit).length > 0);
    const submitKey = submit?.type === 'keyDown' && submit.key === 'Enter';
    if (!loginName?.trim() || !canType(step) || !canType(username) || username.redacted === true ||
        !selectors(username).some(selector => userField.test(selector)) ||
        hasSecretSelector(username) ||
        !selectors(step).some(selector => passwordField.test(splitIdentifier(selector))) ||
        !(submitClick || submitKey) || !topFrame(submit)) {
      const field = label(step) ?? css(step) ?? 'secret field';
      const safeField = [...secrets].some(value => field.includes(value))
        ? 'secret field' : field.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ');
      throw new Error('Secret recorded in field "' + safeField +
        '". Create a login on the agent’s Logins tab and re-run with --login using a username, secret and submit sequence.');
    }

    replacements.set(index - 1, { type: 'login', name: loginName });
    replacements.set(index, null);
    replacements.set(index + 1, null);
    const keyUp = steps[index + 2];
    if (submitKey && keyUp?.type === 'keyUp' && keyUp.key === 'Enter' && topFrame(keyUp)) {
      replacements.set(index + 2, null);
    }
  });
  return { replacements, secrets };
}

function privateHost(url) {
  const host = url.hostname.replace(/\.$/, '');
  if (host === 'localhost' || host === '[::1]' || /\.(local|internal|lan|corp)$/.test(host)) return true;
  // URL.hostname canonicalizes IPv4 literals to dotted decimal.
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

const privateWarning = 'Warning: MIA’s cloud browser may not reach this private URL.';
const scrollAmount = pixels => pixels >= 600 ? 'page' : pixels >= 200 ? 'half' : 'line';

function waitTarget(step) {
  if (step.type === 'waitForElement') {
    const text = label(step);
    if (text) return { text };
    const selector = css(step);
    return selector ? { selector } : undefined;
  }
  // Only recognize existence checks whose behavior can be represented by wait_for.
  const match = /^\s*(?:!!\s*)?document\.querySelector\(\s*(['"])([^'"\\]+)\1\s*\)(?:\s*!==?\s*null)?\s*;?\s*$/
    .exec(step.expression);
  return match ? { selector: match[2] } : undefined;
}

export function mapRecording(recording, { name, description, login } = {}) {
  if (!Array.isArray(recording?.steps)) throw new Error('Recorder export must contain a steps array.');
  const { replacements, secrets } = stripSecrets(recording.steps, login);
  const report = [];
  const steps = [];
  const pressed = new Map();
  const positions = new Map();
  let previous;
  let beforeScroll;
  let scroll;
  let dropdown;
  const keyboardChoices = [];
  const sources = new Map();
  const record = (index, status, detail = '') => {
    const type = recording.steps[index]?.type;
    report[index] = (index + 1) + '. ' + (supported.has(type) ? type : 'unsupported') +
      ' — ' + status + (detail ? ' — ' + detail : '');
  };
  const add = (index, step, detail) => {
    // A field's earlier partial text (e.g. an autocomplete firing change mid-typing) is replaced by the later one.
    const at = steps.findLastIndex(item => item.type !== 'scroll');
    const earlier = steps[at];
    if (step.type === 'type' && earlier?.type === 'type' && !earlier.submit &&
        earlier.selector === step.selector && earlier.target === step.target) {
      steps.splice(at, 1);
      record(sources.get(earlier), 'merged', 'A later change to the same field replaces this text.');
    }
    steps.push(step);
    sources.set(step, index);
    record(index, 'converted', detail);
  };
  const drop = (index, detail) => record(index, 'dropped-with-warning', detail);

  recording.steps.forEach((step, index) => {
    if (step?.type !== 'scroll') scroll = undefined;
    // The step before any scrolls that lead up to this one.
    if (recording.steps[index - 1]?.type !== 'scroll') beforeScroll = previous;
    if (replacements.has(index)) {
      const replacement = replacements.get(index);
      if (replacement) steps.push(replacement);
      record(index, 'replaced-by-login');
      previous = undefined;
      if (navigations(step).length) previous = step;
      return;
    }
    const prior = previous;
    previous = step;
    if (!step || typeof step !== 'object') return drop(index, 'Invalid Recorder step.');
    if (step.redacted === true && step.type === 'change') {
      previous = undefined;
      return drop(index, 'Skipped a one-time code or card field; enter it live');
    }
    if (!topFrame(step)) return drop(index, 'Secondary tabs and frames are unsupported.');
    switch (step.type) {
      case 'setViewport':
        record(index, 'dropped', 'Viewport settings are ignored.');
        previous = prior;
        return;
      case 'navigate': {
        const url = webUrl(step.url);
        if (!url) return drop(index, 'Expected an HTTP or HTTPS URL without embedded credentials.');
        const warning = privateHost(url) ? privateWarning : '';
        if (step.fromSubmit === true) {
          positions.clear();
          return record(index, 'merged', ['The preceding submit already navigates.', warning].filter(Boolean).join(' '));
        }
        // Clicking scrolls the target into view first, so the click can sit before scroll steps.
        const trigger = prior?.type === 'scroll' ? beforeScroll : prior;
        if (trigger?.type === 'click' && navigations(trigger).some(event => !event.url || event.url === step.url)) {
          return record(index, 'merged', ['The preceding click already navigates.', warning].filter(Boolean).join(' '));
        }
        positions.clear();
        return add(index, { type: 'open', url: step.url }, warning);
      }
      case 'click':
      case 'change': {
        const redactedClick = step.type === 'click' && step.redacted === true;
        const text = redactedClick ? undefined : label(step);
        const selector = css(step);
        if (redactedClick && !selector) {
          previous = undefined;
          return drop(index, 'Skipped a redacted field click without a replayable selector.');
        }
        // The user's own clicks that open the dropdown just before or after the choice are part of it.
        if (step.type === 'click' && selector && dropdown?.selector === selector && steps.at(-1) === dropdown.last) {
          return record(index, 'merged', openingDropdown);
        }
        if (nativeSelect(step)) {
          if (typeof step.value !== 'string' || !step.value.trim()) return drop(index, 'Expected a dropdown choice.');
          // A later choice in the same dropdown replaces the one just before it, whichever form either took.
          // The earlier block is found by identity: a released modifier can insert a step before it.
          if (dropdown?.selector === selector && steps.at(-1) === dropdown.last) {
            record(sources.get(dropdown.first), 'merged', 'A later choice in the same dropdown replaces this one.');
            steps.splice(steps.indexOf(dropdown.first));
          }
          const arrows = step.option?.enabledBefore;
          // Older recordings lack the option position; very long lists keep the type step.
          if (!Number.isSafeInteger(arrows) || arrows < 0 || arrows > maxDropdownArrows) {
            const typed = { type: 'type', selector, text: step.value };
            add(index, typed, dropdownWarning);
            dropdown = { selector, first: typed, last: typed };
            return;
          }
          const opener = steps.at(-1);
          const openerIndex = sources.get(opener);
          if (opener?.type === 'click' && recording.steps[openerIndex]?.type === 'click' &&
              css(recording.steps[openerIndex]) === selector) {
            steps.pop();
            record(openerIndex, 'merged', openingDropdown);
          }
          // Home reaches the first enabled option; ArrowDown, like Chrome, skips disabled ones.
          const keys = [{ type: 'key', keys: 'Home' }, ...Array.from({ length: arrows }, () => ({ type: 'key', keys: 'ArrowDown' })),
            { type: 'key', keys: 'Enter' }];
          const click = { type: 'click', selector };
          // Verified in MIA's browser, so this is a note, not a warning.
          add(index, click, `saved as keyboard steps (click, Home, ↓ ×${arrows}, Enter).`);
          steps.push(...keys);
          dropdown = { selector, first: click, last: keys.at(-1) };
          keyboardChoices.push({ index, click, length: keys.length + 1, arrows, type: { type: 'type', selector, text: step.value } });
          return;
        }
        if (step.type === 'change' && !canType(step)) return drop(index, 'Select changes are unsupported.');
        if (!text && !selector) return drop(index, 'No supported text, aria or CSS selector.');
        if (step.type === 'change') {
          if (typeof step.value !== 'string') return drop(index, 'Expected a text change.');
          if (prior?.waitForTarget === true && onlyFocuses(prior, step)) steps.push({ type: 'wait_for', selector });
          return add(index, { type: 'type', text: step.value, ...(text ? { target: text } : { selector }) });
        }
        const textEntry = step.textEntry === true && !redactedClick;
        if (!redactedClick && onlyFocuses(step, recording.steps[index + 1])) {
          return record(index, 'dropped', 'Focus-only click.');
        }
        if (textEntry && !selector) return drop(index, 'Text field click requires a CSS selector.');
        if (navigations(step).length) positions.clear();
        const warning = navigations(step).some(event => {
          const url = webUrl(event.url);
          return url && privateHost(url);
        }) ? privateWarning : '';
        const target = text && !textEntry && !(step.preferCss === true && selector) ? { text } : { selector };
        // A link found only by position is often inside a hover menu that is closed on replay; open its page instead.
        const destination = navigations(step).map(event => webUrl(event.url)).find(Boolean);
        // Only a link, or an element inside one (some compound is an <a>), goes straight to its page;
        // a form submit must still click.
        if (positionalSelector(target.selector) && /(?:^|[\s>])a(?:[:.[#][^\s>]*)?(?=$|[\s>])/.test(target.selector) &&
            !textEntry && destination) {
          return add(index, { type: 'open', url: destination.href }, warning);
        }
        if (step.waitForTarget === true) steps.push({ type: 'wait_for', ...target });
        const position = positionalSelector(target.selector) ? positionWarning : '';
        const newTab = step.opensTab === true ? newTabWarning : '';
        const player = step.playerControl === true ? playerControlWarning : '';
        return add(index, { type: 'click', ...target }, [warning, position, newTab, player].filter(Boolean).join(' '));
      }
      case 'keyDown': {
        if (typeof step.key !== 'string' || (!step.key.trim() && step.key !== ' ')) return drop(index, 'Missing key.');
        const chord = [...pressed.keys()].filter(key => modifiers.has(key) && key !== step.key);
        const last = steps.at(-1);
        if (step.key === 'Enter' && !chord.length && prior?.type === 'change' && last?.type === 'type' &&
            report[index - 1]?.includes(' — converted')) {
          last.submit = true;
          pressed.set(step.key, { index, used: true });
          return record(index, 'merged', 'Enter submits the preceding type step.');
        }
        if (modifiers.has(step.key)) {
          if (pressed.has(step.key)) return record(index, 'merged', 'Modifier already held.');
          pressed.set(step.key, { index, position: steps.length, used: false });
          return;
        }
        for (const key of chord) {
          const modifier = pressed.get(key);
          modifier.used = true;
          record(modifier.index, 'merged', 'Modifier included in key chord.');
        }
        pressed.set(step.key, { index, used: true });
        const key = step.key === '+' ? 'Plus' : step.key === ' ' ? 'Space' : step.key;
        return add(index, { type: 'key', keys: [...chord, key].join('+') });
      }
      case 'keyUp': {
        const down = pressed.get(step.key);
        if (!down) return drop(index, 'No matching keyDown.');
        pressed.delete(step.key);
        if (!down.used) {
          steps.splice(down.position, 0, { type: 'key', keys: step.key });
          record(down.index, 'converted');
        }
        return record(index, 'merged', 'Paired with keyDown.');
      }
      case 'scroll': {
        const target = css(step) ?? '';
        const last = positions.get(target) ?? { x: 0, y: 0 };
        const { x = last.x, y = last.y } = step;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          scroll = undefined;
          return drop(index, 'Invalid scroll coordinates.');
        }
        positions.set(target, { x, y });
        const dy = y - last.y;
        if (!dy) {
          scroll = undefined;
          return drop(index, 'No vertical displacement.');
        }
        const warning = x !== last.x || target ? 'Warning: only whole-page vertical scrolling is supported.' : '';
        if (scroll?.target === target) {
          scroll.dy += dy;
          if (scroll.dy === 0) {
            steps.pop();
            record(scroll.index, 'merged', 'Net displacement is zero.');
            scroll = undefined;
          } else {
            scroll.step.direction = scroll.dy < 0 ? 'up' : 'down';
            scroll.step.amount = scrollAmount(Math.abs(scroll.dy));
          }
          return record(index, 'merged', warning || 'Combined with preceding scroll.');
        }
        const mapped = { type: 'scroll', direction: dy < 0 ? 'up' : 'down', amount: scrollAmount(Math.abs(dy)) };
        scroll = { target, dy, step: mapped, index };
        return add(index, mapped, warning);
      }
      case 'waitForElement':
      case 'waitForExpression': {
        const target = waitTarget(step);
        if (!target) return drop(index, 'Wait cannot be represented as text or CSS.');
        const timeout = Number.isSafeInteger(step.timeout) && step.timeout > 0 ? { timeout_ms: step.timeout } : {};
        const extra = step.visible === false || (step.count !== undefined && step.count !== 1) ||
          (step.operator !== undefined && step.operator !== '>=') ||
          step.properties !== undefined || step.attributes !== undefined;
        if (extra) return drop(index, 'Wait conditions beyond element presence are unsupported.');
        return add(index, { type: 'wait_for', ...target, ...timeout });
      }
      default:
        return drop(index, 'Unsupported Recorder step.');
    }
  });

  for (const [key, entry] of pressed) {
    if (!entry.used) drop(entry.index, 'Modifier ' + key + ' was never released or used.');
  }
  // Over the step limit, the longest keyboard dropdown choices go back to single type steps until it fits.
  const live = keyboardChoices.filter(choice => steps.includes(choice.click)).sort((a, b) => b.arrows - a.arrows);
  const fellBack = [];
  for (const choice of live) {
    if (steps.length <= maxSteps) break;
    steps.splice(steps.indexOf(choice.click), choice.length, choice.type);
    record(choice.index, 'converted', dropdownFallbackWarning);
    fellBack.push(choice.type);
  }
  // Positions in playbook.steps of the type steps that replaced keyboard choices, in step order.
  const fallbacks = fellBack.map(step => steps.indexOf(step)).sort((a, b) => a - b);
  const playbook = { name, description, steps };
  const containsSecret = value => {
    if (typeof value === 'string') return [...secrets].some(secret => value.includes(secret));
    return value && typeof value === 'object' && Object.values(value).some(containsSecret);
  };
  if (secrets.size && containsSecret({ playbook, report })) {
    throw new Error('A recorded secret appears outside the login sequence. Create a login on the agent’s Logins tab and re-run with --login after removing the additional occurrence.');
  }
  return { playbook: validatePlaybook(playbook), report, fallbacks };
}

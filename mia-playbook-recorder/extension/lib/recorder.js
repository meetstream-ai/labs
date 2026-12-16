// Keep this pattern aligned with stripSecrets in src/core/convert.js.
const passwordPattern = /pass(word|code)?|pwd|secret|token|api.?key/i;
const otherSecretPattern = /(?:^|[^a-z0-9])(?:t?otp[a-z0-9]*|pin(?:code|number|input|field|entry|value|digit|[0-9])*|(?:cvv|cvc|csc)[0-9]*|one[-_ ]?time(?:[-_ ]?code)?|card[-_ ]?(?:number|code|security)|(?:security|verification)[-_ ]?code|[a-z]*(?:otp|pin)|(?:mfa|2fa|auth|sms|login|access|verify)[-_ ]?code|digit[-_ ]?code)(?=$|[^a-z0-9])|(?:^|[#/"'=])code(?=$|["'\]])/i;
const secretPattern = new RegExp(passwordPattern.source + '|' + otherSecretPattern.source, 'i');
const splitIdentifier = value => value.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
const navigationKeys = new Set(['Enter', 'Tab']);
const modifierKeys = new Set(['Alt', 'Control', 'Meta', 'Shift']);
const shortcutKeys = new Set(['Escape', ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`)]);

const clean = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

// One-time codes, PINs and card fields can be masked without an autocomplete hint.
export function isOtherSecret(field) {
  return /(?:^|\s)cc-[\w-]+(?:\s|$)/i.test(field.autocomplete ?? '') ||
    [field.name, field.id, field.autocomplete, field.placeholder, field.accessibleName]
      .some(value => typeof value === 'string' && otherSecretPattern.test(splitIdentifier(value)));
}

export function isSignInPassword(field = {}) {
  return field.type?.toLowerCase() === 'password' && !isOtherSecret(field);
}

export function isSecret(field = {}) {
  return field.type === 'secret' || field.type?.toLowerCase() === 'password' ||
    /(?:current-password|new-password|one-time-code|cc-number|cc-csc)/i.test(field.autocomplete ?? '') ||
    [field.name, field.id, field.autocomplete, field.placeholder, field.accessibleName, field.text, field.css]
      .some(value => typeof value === 'string' && secretPattern.test(splitIdentifier(value)));
}

export function selectorsFor(field) {
  if (field?.control !== false && isSecret(field)) {
    return [[isSignInPassword(field) ? 'aria/Password' : 'aria/Secret']];
  }
  const candidates = [
    clean(field.accessibleName) && `aria/${clean(field.accessibleName)}`,
    clean(field.text) && `text/${clean(field.text)}`,
    field.css
  ];
  return candidates.filter(Boolean).map(selector => [selector]);
}

// A link's href may join a selector only when navigation cleaning would keep it whole.
export function safeHref(value, base, afterSecret = false) {
  try {
    const url = new URL(value, base).href;
    return makeStep({ type: 'navigate', url, afterSecret })?.url === url;
  } catch { return false; }
}

export function makeStep(event) {
  switch (event.type) {
    case 'navigate': {
      let url;
      try { url = new URL(event.url); } catch { return; }
      if (!['http:', 'https:'].includes(url.protocol)) return;
      url.username = '';
      url.password = '';
      for (const key of [...url.searchParams.keys()]) {
        if (secretPattern.test(splitIdentifier(key))) url.searchParams.delete(key);
      }
      if (/(?:[?&#]|^)[^=#&]*(?:password|passcode|pwd|pin|otp|secret|token|api.?key)[^=#&]*=/i.test(url.hash)) {
        url.hash = '';
      }
      if (event.afterSecret) {
        // A GET form can submit a password under an arbitrary parameter name.
        url.search = '';
        url.hash = '';
      }
      return { type: 'navigate', url: url.href };
    }
    case 'click':
    case 'change': {
      const selectors = selectorsFor(event.field);
      if (!selectors.length) return;
      const step = { type: event.type, selectors };
      const secret = isSecret(event.field);
      if (event.field.control !== false && secret && !isSignInPassword(event.field)) {
        step.redacted = true;
        if (event.type === 'click' && event.field.css) selectors.push([event.field.css]);
      }
      if (event.type === 'change') step.value = secret ? '' : (event.value ?? '');
      if (event.type === 'change' && !secret && event.option &&
          ['index', 'count', 'enabledBefore'].every(key => Number.isSafeInteger(event.option[key]) && event.option[key] >= 0)) {
        step.option = { index: event.option.index, count: event.option.count, enabledBefore: event.option.enabledBefore };
      }
      if (event.type === 'click') {
        if (event.textEntry) step.textEntry = true;
        if (event.preferCss && event.field.css) step.preferCss = true;
        if (event.waitForTarget) step.waitForTarget = true;
        if (event.playerControl) step.playerControl = true;
      }
      return step;
    }
    case 'keyDown':
    case 'keyUp': {
      if (typeof event.key !== 'string') return;
      if (!navigationKeys.has(event.key) && (isSecret(event.field) ||
          !(modifierKeys.has(event.key) || shortcutKeys.has(event.key) ||
            (!event.altGraph && (event.ctrl || event.meta || event.alt) && /^[a-z0-9+ -]$/i.test(event.key))))) return;
      return { type: event.type, key: event.key };
    }
    case 'scroll': {
      if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) return;
      const step = { type: 'scroll', x: event.x, y: event.y };
      if (event.field) step.selectors = selectorsFor(event.field);
      return step;
    }
  }
}

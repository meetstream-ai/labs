// After the user confirms, fills and saves the password on the agent's Logins tab.
// The extension keeps passwords only in Chrome memory for up to 10 minutes and never writes them to disk.
(() => {
  const otherSecret = /authenticator|totp|otp|2fa|secret|seed/i;

  const labelsOf = (root, input) => [
    input.getAttribute('aria-label'),
    input.getAttribute('aria-labelledby')?.trim().split(/\s+/)
      .map(id => root.getElementById?.(id)?.textContent).filter(Boolean).join(' '),
    input.closest('label')?.textContent,
    input.id && [...root.querySelectorAll('label')].find(label => label.getAttribute('for') === input.id)?.textContent
  ].filter(Boolean);
  const isOtherSecret = (root, input) => otherSecret.test([
    ...labelsOf(root, input), input.getAttribute('placeholder'), input.getAttribute('name'), input.id
  ].filter(Boolean).join(' '));
  const type = input => (input.getAttribute('type') ?? 'text').toLowerCase();
  const isPassword = (root, input) => type(input) === 'password' && !isOtherSecret(root, input);

  function findCard(root, name) {
    const expected = name.toLowerCase();
    const isNamedCard = (node, inputs) => {
      const nameFields = inputs.filter(input => type(input) === 'text' &&
        labelsOf(root, input).some(label => /^name\s*\*?$/i.test(label.trim())));
      if (nameFields.length) return nameFields.length === 1 && nameFields[0].value.trim().toLowerCase() === expected;
      const headings = node.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]');
      return [...headings].some(heading => heading.textContent.trim().toLowerCase()
        .replace(/^login\s+\d+\s*[·:–-]\s*/, '') === expected);
    };
    const matches = new Set();
    for (const input of root.querySelectorAll('input')) {
      if (!isPassword(root, input)) continue;
      const boundary = input.closest('section, article, .card');
      for (let node = input.parentElement; node && node !== root; node = node.parentElement) {
        if (['html', 'body', 'main'].includes(node.localName)) break;
        const inputs = [...node.querySelectorAll('input')];
        if (inputs.filter(candidate => isPassword(root, candidate)).length !== 1) break;
        if (isNamedCard(node, inputs)) {
          matches.add(node);
          break;
        }
        if (node === boundary) break;
      }
    }
    if (matches.size === 1) return [...matches][0];
  }

  function setValue(input, value) {
    const setter = globalThis.HTMLInputElement &&
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    // React tracks the native setter, so plain assignment would be ignored on submit.
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fillLogin(root, name, { username, password, paired } = {}) {
    try {
      if (!name || !username || !password || paired !== true) return false;
      const card = findCard(root, name);
      if (!card) return false;
      const inputs = [...card.querySelectorAll('input')];
      const passwordField = inputs.find(input => isPassword(root, input));
      if (!passwordField || passwordField.disabled || passwordField.readOnly) return false;
      const textField = input => ['text', 'email'].includes(type(input)) &&
        !input.disabled && !input.readOnly && !isOtherSecret(root, input);
      const userField = inputs.find(input => textField(input) &&
        labelsOf(root, input).some(label => /^username\s*\*?$/i.test(label.trim()))) ??
        inputs.slice(0, inputs.indexOf(passwordField)).findLast(input => textField(input) && input.value === '');
      if (!userField) return false;
      setValue(userField, username);
      setValue(passwordField, password);
      return { card, userField, passwordField };
    } catch {
      return false;
    }
  }

  const saveButtons = 'button, [role="button"]';
  const enabled = button => !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true';

  function boundSaveButton(card, userField, passwordField) {
    const buttons = [...card.querySelectorAll(saveButtons)].filter(enabled);
    const eligible = buttons.filter(button => /^save( password)?$/i.test(button.textContent.trim()));
    if (eligible.length !== 1) return;
    const [button] = eligible;
    if (button.form) {
      if (button.form === userField.form && button.form === passwordField.form) return button;
    } else if (!userField.form && !passwordField.form && !button.closest('form') && buttons.length === 1) {
      return button;
    }
  }

  const acknowledgment = /saved|password set|updated/i;
  function saveMessages(card) {
    return [card, ...card.querySelectorAll('*')]
      .filter(element => acknowledgment.test(element.textContent) &&
        ![...element.children].some(child => acknowledgment.test(child.textContent)))
      .map(element => element.textContent.trim().toLowerCase())
      .filter(text => !/\bno password saved yet\b/i.test(text));
  }

  const errorCount = text => [...text.matchAll(/error|failed|invalid/gi)].length;

  async function saveLogin(root, name, requestId, { card, userField, passwordField }, { username, password }) {
    const button = boundSaveButton(card, userField, passwordField);
    if (!button) return { saved: false, reason: 'ambiguous-save' };

    await new Promise(resolve => requestAnimationFrame(resolve));
    const approved = await chrome.runtime.sendMessage({ kind: 'login.submit', requestId });
    if (!approved?.ok) return { saved: false, reason: 'unconfirmed' };
    if (boundSaveButton(card, userField, passwordField) !== button) return { saved: false, reason: 'ambiguous-save' };
    if (findCard(root, name) !== card || !card.contains(userField) || !card.contains(passwordField) ||
        userField.value !== username || passwordField.value !== password || passwordField.disabled) {
      return { saved: false, reason: 'unconfirmed' };
    }
    const savedBefore = new Set(saveMessages(card));
    const errorsBefore = errorCount(card.textContent);
    if (!Number.isFinite(approved.expiresAt) || Date.now() >= approved.expiresAt) {
      return { saved: false, reason: 'unconfirmed' };
    }
    button.click();
    const deadline = performance.now() + 10_000;
    while (true) {
      const text = card.textContent;
      if (errorCount(text) > errorsBefore) return { saved: false, reason: 'error' };
      if (saveMessages(card).some(message => !savedBefore.has(message))) return { saved: true };
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { saved: false, reason: 'unconfirmed' };
      await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
  }

  globalThis.miaFillLogin = (...args) => Boolean(fillLogin(...args));
  if (!globalThis.chrome?.runtime?.id || globalThis.miaPrefillRan) return;
  globalThis.miaPrefillRan = true;

  (async () => {
    let ok = false;
    let saved = false;
    let reason;
    let name;
    let requestId;
    try {
      ({ name, requestId } = await chrome.runtime.sendMessage({ kind: 'login.target' }) ?? {});
      if (!name) return;
      // The dashboard renders the Logins tab after it loads the agent.
      for (let tries = 0; tries < 50 && !findCard(document, name); tries++) await new Promise(r => setTimeout(r, 300));
      if (!findCard(document, name)) return;
      const credential = await chrome.runtime.sendMessage({ kind: 'login.prefill', requestId });
      const fields = fillLogin(document, name, credential ?? {});
      ok = Boolean(fields);
      if (fields) ({ saved, reason } = await saveLogin(document, name, requestId, fields, credential));
    } catch {
      if (ok) reason = 'unconfirmed';
    } finally {
      if (name) chrome.runtime.sendMessage({ kind: 'login.prefilled', name, ok, saved, reason, requestId }).catch(() => {});
    }
  })();
})();

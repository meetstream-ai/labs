(() => {
  if (globalThis.miaRecorderInstalled) return;
  globalThis.miaRecorderInstalled = true;

  const builders = import(chrome.runtime.getURL('lib/recorder.js'));
  let listeners;
  let finish;
  let recordingId;
  let activeRecordingId;
  let safeHref = () => false;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const textInputTypes = new Set(['text', 'search', 'email', 'tel', 'url', 'number']);

  // State (is-active), framework (w-inline-block) and generated (css-1x2y) names change between loads.
  const unstableName = /\d|^(?:w|is|has)-|(?:^|[-_])(?:active|current|selected|open|shown?|hidden|hover|focus|disabled|checked|playing|paused)$/i;
  const pageLinkSelector = 'a[href]:not([href^="#"], [href^="javascript:" i])';

  // An icon's own name, used when the clicked element has no visible text or label.
  function iconLabel(element) {
    const images = element.matches('img[alt]') ? [element] : element.querySelectorAll('img[alt]');
    for (const image of images) {
      const alt = image.getAttribute('alt')?.replace(/\s+/g, ' ').trim();
      if (alt && alt.length <= 160 && !/[\x00-\x1f\x7f]/.test(alt)) return alt;
    }
    const titles = element.matches('svg') ? element.querySelectorAll('title') : element.querySelectorAll('svg title');
    for (const title of titles) {
      const text = title.textContent?.replace(/\s+/g, ' ').trim();
      if (text && text.length <= 160 && !/[\x00-\x1f\x7f]/.test(text)) return text;
    }
    return '';
  }

  // A selector from the element's own id, attributes, label or class, or '' when it has none that is unique.
  function stableSelector(element) {
    const tag = element.localName;
    const root = element.getRootNode();
    const unique = selector => root.querySelectorAll(selector).length === 1;
    if (element.id) {
      // The converter needs the tag to recognize unsupported select changes.
      const id = `${tag === 'select' ? tag : ''}#${CSS.escape(element.id)}`;
      if (unique(id)) return id;
    }
    // href keeps icon-only links stable when the nav layout shifts; positions do not.
    for (const attribute of ['data-testid', 'name', 'href', 'type']) {
      const value = element.getAttribute(attribute);
      if (!value || (attribute === 'href' && !safeHref(value, element.baseURI))) continue;
      const selector = `${tag}[${attribute}=${CSS.escape(value)}]`;
      if (unique(selector)) return selector;
    }
    // Icon-only controls (a video's play button) have no text; their label or own class finds them
    // in MIA's browser where a long position path does not. A toggle's label flips (Pause/Play), so it is skipped.
    // A page link keeps its position path, which the converter turns into opening its page (hover menus).
    if (element.matches(pageLinkSelector)) return '';
    const label = element.getAttribute('aria-label');
    if (label && !/[\x00-\x1f\x7f]/.test(label) && !element.matches('[aria-pressed], [aria-expanded]')) {
      const selector = `${tag}[aria-label="${label.replace(/["\\]/g, '\\$&')}"]`;
      if (unique(selector)) return selector;
    }
    // A title names an icon-only control that has no visible text; a toggle's title can flip too.
    const title = element.getAttribute('title');
    if (title && title.length <= 160 && !/[\x00-\x1f\x7f]/.test(title) &&
        !element.matches('[aria-pressed], [aria-expanded]')) {
      const selector = `${tag}[title="${title.replace(/["\\]/g, '\\$&')}"]`;
      if (unique(selector)) return selector;
    }
    for (const { name, value } of element.attributes) {
      if (!name.startsWith('data-') || unstableName.test(value) || value.length > 40 || /[\x00-\x1f\x7f]/.test(value)) continue;
      const selector = `${tag}[${CSS.escape(name)}${value ? `="${value.replace(/["\\]/g, '\\$&')}"` : ''}]`;
      if (unique(selector)) return selector;
    }
    for (const name of element.classList) {
      if (unstableName.test(name)) continue;
      const selector = `${tag}.${CSS.escape(name)}`;
      if (unique(selector)) return selector;
    }
    return '';
  }

  function shortSelector(element, structuralOnly = false) {
    const tag = element.localName;
    const root = element.getRootNode();
    const unique = selector => root.querySelectorAll(selector).length === 1;
    if (!structuralOnly) {
      const own = stableSelector(element);
      if (own) return own;
    }
    if (unique(tag)) return tag;
    if (!structuralOnly && !element.matches(pageLinkSelector)) {
      // The nearest named ancestor plus a tag path without positions still finds an unnamed element.
      let path = tag;
      for (let node = element.parentElement, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
        const anchor = stableSelector(node);
        if (anchor && unique(`${anchor} > ${path}`)) return `${anchor} > ${path}`;
        path = `${node.localName} > ${path}`;
      }
    }
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      const siblings = Array.from(node.parentNode?.children ?? []).filter(sibling => sibling.localName === node.localName);
      parts.unshift(siblings.length <= 1 ? node.localName : `${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
      if (unique(parts.join(' > '))) break;
    }
    return parts.join(' > ');
  }

  function inputAttributes(element) {
    return {
      type: element.getAttribute('type'),
      autocomplete: element.getAttribute('autocomplete'),
      name: element.getAttribute('name'),
      id: element.id,
      placeholder: element.getAttribute('placeholder')
    };
  }

  function fieldAttributes(element, attributes = inputAttributes(element)) {
    const control = element.matches('input, textarea, select, [contenteditable]');
    const referenced = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
      .map(id => element.getRootNode().getElementById(id)?.textContent).filter(Boolean).join(' ');
    const labels = Array.from(element.labels ?? []).map(label => label.innerText).join(' ');
    const { placeholder } = attributes;
    const aria = element.getAttribute('aria-label');
    const alt = element.getAttribute('alt');
    const title = element.getAttribute('title');
    const text = control ? '' : (element.innerText ?? '').trim().slice(0, 160);
    const buttonText = element.matches('input[type=submit], input[type=button], input[type=reset]')
      ? element.getAttribute('value') : '';
    const ownName = referenced || aria || labels || alt || buttonText || placeholder || title || text;
    // An icon-only control's alt or SVG title is its only name, and can become a text target.
    const icon = ownName ? '' : iconLabel(element);
    return {
      ...attributes,
      control,
      accessibleName: ownName || icon,
      text,
      iconLabel: Boolean((!referenced && !aria && !labels && alt) || icon)
    };
  }

  function pageText(element) {
    const excluded = 'script, style, noscript, template';
    if (element.matches(excluded)) return '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return node.matches(excluded) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    let text = '';
    while (walker.nextNode()) text += walker.currentNode.data;
    return text;
  }

  // How many icons on the page carry this alt or SVG title.
  function iconLabelCount(text) {
    let count = 0;
    for (const image of document.querySelectorAll('img[alt]')) {
      if ((image.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim() === text) count++;
    }
    for (const title of document.querySelectorAll('svg title')) {
      if ((title.textContent ?? '').replace(/\s+/g, ' ').trim() === text) count++;
    }
    return count;
  }

  function needsClickSelector(element, field) {
    const text = field.accessibleName?.replace(/\s+/g, ' ').trim();
    if (field.control || !text || !document.body?.contains(element)) return false;
    if (field.iconLabel) {
      // Preview cannot search alt or SVG title text, so the control's own stable selector wins; a position path does not.
      if (field.css && !field.css.includes(':nth-of-type(')) return true;
      // Alt and SVG title are not page text; they are safe only when no other icon repeats them.
      if (iconLabelCount(text) !== 1) return true;
    } else if (!pageText(element).includes(text)) return true;
    // Another text match within the body can make replay select a different target.
    for (let branch = element; branch?.parentElement && branch !== document.body; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && pageText(sibling).replace(/\s+/g, ' ').includes(text)) return true;
      }
    }
    return false;
  }

  function start(id, { isOtherSecret, isSecret, makeStep, safeHref: hrefCheck }) {
    // After a secret is typed, any query or fragment may carry it, as in navigation cleaning.
    safeHref = (value, base) => hrefCheck(value, base, afterSecret);
    listeners?.abort();
    listeners = new AbortController();
    const pressed = new Set();
    const dirty = new Set();
    const flushed = new WeakSet();
    const appeared = new WeakMap();
    let lastClick = performance.now();
    let afterSecret = false;
    // A field once seen as a password stays secret after a show-password toggle unmasks it.
    const passwords = new WeakSet();
    const secretFields = new WeakSet();
    // A known OTP/card field or one already used as text cannot later become a credential.
    const credentialExcluded = new WeakSet();
    const exclude = element => {
      credentialExcluded.add(element);
      passwords.delete(element);
    };
    // Every field that was ever type=password gets an id, even one classed as a code, so the
    // worker can refuse a credential handoff when a recording holds more than one such change.
    const passwordTyped = new WeakMap();
    const rememberPassword = (element, field) => {
      if (!passwordTyped.has(element)) {
        passwordTyped.set(element, Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join('-'));
      }
      secretFields.add(element);
      if (credentialExcluded.has(element)) return;
      if (isOtherSecret(field ?? fieldAttributes(element))) exclude(element);
      else passwords.add(element);
    };
    const observed = { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'type'],
      attributeOldValue: true };
    // A document observer does not see inside shadow roots, so each open one is watched too.
    const watchedRoots = new WeakSet();
    const watchRoot = root => {
      if (watchedRoots.has(root)) return;
      watchedRoots.add(root);
      observer.observe(root, observed);
      scan(root);
    };
    const scan = root => {
      const inspectInput = element => {
        const attributes = inputAttributes(element);
        if (element.type === 'password') {
          rememberPassword(element, isOtherSecret(attributes) ? attributes : undefined);
        } else {
          if (isOtherSecret(attributes)) exclude(element);
          if (isSecret(attributes)) secretFields.add(element);
        }
      };
      if (root.matches?.('input')) inspectInput(root);
      for (const input of root.querySelectorAll('input')) inspectInput(input);

      // Shadow hosts have no CSS selector. Walk for roots without reading field labels or layout.
      if (root.shadowRoot) watchRoot(root.shadowRoot);
      const hosts = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: element => element.shadowRoot ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      });
      while (hosts.nextNode()) watchRoot(hosts.currentNode.shadowRoot);
    };
    const observer = new MutationObserver(records => {
      // Process type history before scanning added nodes, whose current type may already be text.
      for (const record of records) {
        if (record.attributeName !== 'type' || !record.target.matches('input')) continue;
        const element = record.target;
        if (record.oldValue?.toLowerCase() === 'password' || element.type === 'password') rememberPassword(element);
      }
      const now = performance.now();
      const added = new Set();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element) {
            appeared.set(node, now);
            added.add(node);
          }
        }
        if (record.attributeName === 'hidden' && !record.target.hidden) appeared.set(record.target, now);
      }
      for (const node of added) {
        let ancestor = node.parentElement;
        while (ancestor && !added.has(ancestor)) ancestor = ancestor.parentElement;
        if (!ancestor) scan(node);
      }
    });
    watchRoot(document);
    listeners.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    let username = '';
    let usernameInput;
    const usernameFields = 'input:not([type]), input[type=text], input[type=email], input[type=tel]';
    const pairedWith = passwordInput => {
      if (!usernameInput?.isConnected || !passwordInput.isConnected) return false;
      if (usernameInput.form || passwordInput.form) return usernameInput.form === passwordInput.form;
      let ancestor = passwordInput.parentElement;
      while (ancestor && !ancestor.contains(usernameInput)) ancestor = ancestor.parentElement;
      if (!ancestor || ancestor.matches('html, body, main, [role=main]')) return false;
      return [...ancestor.querySelectorAll(`input[type=password], ${usernameFields}`)]
        .every(input => input === usernameInput || input === passwordInput);
    };
    const describeField = element => {
      const root = element.getRootNode();
      if (root instanceof ShadowRoot && root.mode === 'open') watchRoot(root);
      const attributes = fieldAttributes(element);
      if (element.matches('input[type=password]')) rememberPassword(element, attributes);
      else if (attributes.control && isOtherSecret(attributes)) exclude(element);
      if (passwords.has(element)) return { type: 'password' };
      if (secretFields.has(element)) return { type: 'secret' };
      const field = { ...attributes, css: shortSelector(element) };
      if (field.control && isSecret(field)) {
        secretFields.add(element);
        return { type: 'secret' };
      }
      return field;
    };
    const emit = (step, passwordField) => {
      if (step) chrome.runtime.sendMessage({ kind: 'recorder.step', id, step, passwordField }).catch(() => {});
    };
    const add = (type, handle) => document.addEventListener(type, event => {
      if (event.isTrusted) handle(event, event.composedPath()[0]);
    }, { capture: true, passive: true, signal: listeners.signal });
    const fieldFor = node => node instanceof Element && node.closest(`input, textarea, select, ${editable}`);
    const change = element => {
      dirty.delete(element);
      const field = describeField(element);
      if (field.type !== 'password') credentialExcluded.add(element);
      if (isSecret(field)) {
        afterSecret = true;
        // Only the background worker receives sign-in values, for the dashboard prefill.
        // A port reaches only the background worker; sendMessage would also reach the side panel.
        if (field.type === 'password' && username && element.value) {
          chrome.runtime.connect({ name: 'credential' }).postMessage({ id, username, password: element.value,
            paired: pairedWith(element), field: passwordTyped.get(element) });
        }
        return makeStep({ type: 'change', field });
      }
      if (element.matches('input[type=file], input[type=hidden]')) return;
      // A dropdown choice is kept as the option's visible label, which replay matches first.
      const value = element.isContentEditable ? element.innerText
        : element.matches('select:not([multiple])') ? (element.selectedOptions[0]?.label ?? element.value).trim() : element.value;
      if (element.matches(usernameFields)) {
        username = value;
        usernameInput = element;
      }
      // A dropdown's position lets the converter replay it as keyboard steps.
      const options = element.matches('select:not([multiple])') && element.selectedIndex >= 0 ? [...element.options] : null;
      const option = options && { index: element.selectedIndex, count: options.length,
        enabledBefore: options.slice(0, element.selectedIndex).filter(item => !item.matches(':disabled')).length };
      return makeStep({ type: 'change', field, value, option });
    };
    const flush = field => {
      emit(change(field), passwordTyped.get(field));
      flushed.add(field);
    };

    const click = (event, node) => {
      if (!(node instanceof Element)) return;
      if (event.button > 1) return;
      if (event.detail === 0 && pressed.has('Enter')) return;
      const target = node.closest(`button, a, input, label, select, textarea, [role=button], [role=link], [role=option], ${editable}`) ?? node;
      const modified = event.button === 1 || event.ctrlKey || event.metaKey;
      const anchor = target.closest('a[href]:not([download])');
      if (anchor && (event.shiftKey || event.altKey)) return;
      const newTab = anchor &&
        (modified || (anchor.target || document.querySelector('base[target]')?.target)?.toLowerCase() === '_blank');
      if (event.type === 'auxclick' && !newTab) return;
      if (newTab) {
        for (const field of dirty) flush(field);
        // MIA's browser has one tab, so a link that opens a new tab is saved as opening its page here.
        const page = makeStep({ type: 'navigate', url: anchor.href, afterSecret });
        if (page) return emit(page);
      }
      // A label triggers a second click on its associated form control.
      if (target.control) return;
      const field = describeField(target);
      if (field.type === 'secret' && target.getRootNode() === document) {
        // Keep focus replayable without copying identifiers or labels from a secret input.
        field.css = shortSelector(target, true);
        if (target.matches('input')) field.css += ':not([type=submit i], [type=button i], [type=reset i], [type=image i])';
      }
      const textEntry = field.css && (target.matches(`textarea, ${editable}`) ||
        (target.matches('input') && textInputTypes.has(target.type)));
      let waitForTarget = false;
      if (field.control === false || !isSecret(field)) {
        for (let ancestor = target; ancestor; ancestor = ancestor.parentElement) {
          if ((appeared.get(ancestor) ?? 0) - lastClick >= 500) {
            waitForTarget = true;
            break;
          }
        }
      }
      lastClick = performance.now();
      // A media player's own control (e.g. a Video.js mute button) sits in the player's shadow root with a generated
      // id and a label that flips (Mute/Unmute); save its tag path instead, and flag it for the converter.
      const root = target.getRootNode();
      // The media element may be inside the shadow root or slotted into its host (Video.js v10 <video-skin>).
      const playerControl = root instanceof ShadowRoot &&
        Boolean(root.querySelector('video, audio') ?? root.host.querySelector('video, audio'));
      if (playerControl) field.css = shortSelector(target, true);
      const step = makeStep({ type: 'click', field, textEntry, waitForTarget, playerControl,
        preferCss: playerControl || needsClickSelector(target, field) });
      if (step && newTab) step.opensTab = true;
      emit(step);
    };
    add('click', click);
    add('auxclick', click);
    add('input', (_, node) => {
      const field = fieldFor(node);
      if (field) flushed.delete(field);
      if (field && !field.matches('input[type=checkbox], input[type=radio], select')) {
        if (!dirty.has(field) && isSecret(describeField(field))) {
          afterSecret = true;
          chrome.runtime.sendMessage({ kind: 'recorder.secret', id }).catch(() => {});
        }
        if (!passwords.has(field)) credentialExcluded.add(field);
        dirty.add(field);
      }
    });
    add('change', (_, node) => {
      const field = fieldFor(node);
      if (field && !flushed.delete(field) && !field.matches('input[type=checkbox], input[type=radio]')) {
        emit(change(field), passwordTyped.get(field));
      }
    });
    add('focusout', (_, node) => {
      const field = fieldFor(node);
      if (dirty.has(field)) flush(field);
    });
    window.addEventListener('blur', () => {
      for (const field of dirty) flush(field);
    }, { signal: listeners.signal });
    add('keydown', (event, node) => {
      if (!(event instanceof KeyboardEvent) || event.repeat || event.isComposing) return;
      const element = fieldFor(node);
      const field = element ? describeField(element) : undefined;
      if ((event.key === 'Tab' || (event.key === 'Enter' && !element?.matches('textarea, [contenteditable]'))) && dirty.has(element)) {
        // Preserve the order of typing and the following submit or focus change.
        flush(element);
      }
      const step = makeStep({ type: 'keyDown', key: event.key, field,
        ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey, altGraph: event.getModifierState('AltGraph') });
      if (step) pressed.add(step.key);
      emit(step);
    });
    add('keyup', event => {
      if (!(event instanceof KeyboardEvent)) return;
      if (pressed.delete(event.key)) emit({ type: 'keyUp', key: event.key });
    });
    add('scroll', (_, node) => {
      if (node === document) emit(makeStep({ type: 'scroll', x: scrollX, y: scrollY }));
      else if (node instanceof Element) {
        const field = describeField(node);
        // Native input scrolling follows the caret and can reveal credential length.
        if (isSecret(field)) return;
        emit(makeStep({ type: 'scroll', field, x: node.scrollLeft, y: node.scrollTop }));
      }
    });
    finish = () => {
      listeners.abort();
      return [...dirty].filter(element => element.isConnected)
        .map(element => ({ step: change(element), passwordField: passwordTyped.get(element) })).filter(entry => entry.step);
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.kind === 'recorder.activate') {
      if (Date.now() >= message.expiresAt) return reply(false);
      if (activeRecordingId === message.id) return reply(true);
      recordingId = message.id;
      builders.then(module => {
        if (recordingId !== message.id || Date.now() >= message.expiresAt) return reply(false);
        start(message.id, module);
        activeRecordingId = message.id;
        reply(true);
      }, () => reply(false));
      return true;
    }
    if (message.kind === 'recorder.deactivate' && message.id === recordingId) {
      recordingId = undefined;
      activeRecordingId = undefined;
      listeners?.abort();
      const pending = message.flush === false ? [] : finish?.() ?? [];
      finish = undefined;
      reply(pending);
    }
  });
})();

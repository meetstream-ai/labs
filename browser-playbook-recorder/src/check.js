import puppeteer from 'puppeteer';
import { validatePlaybook } from './core/playbook.js';

const timeout = 5_000;
const openTimeout = 30_000;
const loginPrefix = name => 'PLAYBOOK_LOGIN_' + name.toUpperCase().replace(/[^A-Z0-9_]/g, '_');

function textSelector(text) {
  return '::-p-text(' + JSON.stringify(text) + ')';
}

async function clickTarget(page, selector) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const target = await page.waitForSelector(selector, { visible: true, timeout: Math.max(1, deadline - Date.now()) });
    try {
      let ready = false;
      try {
        if (!await target.evaluate(element => element.matches(':disabled'))) {
          await target.scrollIntoViewIfNeeded();
          const point = await target.clickablePoint();
          await page.mouse.move(point.x, point.y);
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            ready = await target.evaluate(async (element, { x, y }, remaining) => {
              let timer;
              const ready = await Promise.race([
                new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
                new Promise(resolve => { timer = setTimeout(resolve, remaining, false); })
              ]);
              clearTimeout(timer);
              if (!ready || !element.isConnected || element.matches(':disabled')) return false;
              const hit = element.getRootNode().elementFromPoint(x, y);
              return element.contains(hit) || (hit?.contains(element) && getComputedStyle(element).pointerEvents === 'none');
            }, point, remaining);
          }
        }
      } catch {
        // The target may detach while scrolling, positioning or moving the pointer.
      }
      if (ready && Date.now() < deadline) {
        // Once dispatch starts, an error cannot prove the page did not receive the action.
        await page.mouse.down();
        await page.mouse.up();
        return;
      }
    } finally {
      await target.dispose().catch(() => {});
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  }
  throw new Error('Click target unavailable before timeout.');
}

async function typeByLabel(page, target, text) {
  const handle = await page.waitForFunction(label => {
    const normalize = value => value?.trim().replace(/\s+/g, ' ').toLowerCase();
    const expected = normalize(label);
    return [...document.querySelectorAll('input, textarea, [contenteditable="true"]')].find(field => {
      if (!field.getClientRects().length || field.disabled) return false;
      const namedBy = field.getAttribute('aria-labelledby')?.split(/\s+/)
        .map(id => document.getElementById(id)?.textContent ?? '').join(' ');
      const names = [field.getAttribute('aria-label'), namedBy, field.getAttribute('placeholder'),
        ...Array.from(field.labels ?? [], item => item.textContent)];
      return names.some(name => normalize(name) === expected);
    });
  }, { timeout }, target);
  try {
    await handle.asElement().asLocator().setTimeout(timeout).fill(text);
  } finally {
    await handle.dispose();
  }
}

async function pressKeys(page, keys) {
  const parts = keys.split('+');
  const keyNames = { Ctrl: 'Control', Cmd: 'Meta', Plus: '+' };
  const resolve = key => keyNames[key] ?? key;
  const held = [];
  try {
    for (const key of parts.slice(0, -1).map(resolve)) {
      await page.keyboard.down(key);
      held.push(key);
    }
    await page.keyboard.press(resolve(parts.at(-1)));
  } finally {
    for (const key of held.reverse()) await page.keyboard.up(key);
  }
}

async function login(page, name, env) {
  const prefix = loginPrefix(name);
  const username = env[prefix + '_USERNAME'];
  const password = env[prefix + '_PASSWORD'];
  if (!username || !password) return 'skipped (no credentials)';

  const identifier = 'input:is([type="email"], [autocomplete~="username"], [name*="user" i], ' +
    '[name*="email" i], [id*="user" i], [id*="email" i], [aria-label*="user" i], [aria-label*="email" i])' +
    ':not([type="hidden"], [type="password"], [disabled])';
  const passwordField = 'input[type="password"]:not([disabled])';
  for (const [selector, value] of [[identifier, username], [passwordField, password]]) {
    const field = await page.waitForSelector(selector, { visible: true, timeout });
    try {
      await field.asLocator().setTimeout(timeout).fill(value);
    } finally {
      await field.dispose();
    }
  }
  await page.keyboard.press('Enter');
  return 'credentials entered and form submitted';
}

const failureReasons = {
  open: 'page could not be opened',
  click: 'click target unavailable or click failed',
  type: 'field unavailable or text entry failed',
  scroll: 'page could not be scrolled',
  key: 'key or key chord could not be pressed',
  wait_for: 'wait target unavailable before timeout',
  say: 'text could not be printed',
  wait: 'pause did not finish',
  login: 'login fields unavailable or form submission failed'
};

export async function checkPlaybook(playbook, {
  headed = false, env = process.env, log = console.log,
  launch = options => puppeteer.launch({ ...options, defaultViewport: { width: 1280, height: 720 } })
} = {}) {
  validatePlaybook(playbook);
  const secretKeys = key => key === 'MEETSTREAM_API_KEY' || /^PLAYBOOK_LOGIN_.*_(USERNAME|PASSWORD)$/i.test(key);
  const chromeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretKeys(key)));
  const secrets = Object.entries(env).filter(([key, value]) => secretKeys(key) && value).map(([, value]) => value);
  let browser;
  try {
    browser = await launch({ headless: !headed, env: chromeEnv });
  } catch {
    throw new Error('Could not launch Chrome. Install Puppeteer’s Chrome or set PUPPETEER_EXECUTABLE_PATH.');
  }

  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(timeout);
    let passed = true;

    for (const [index, step] of playbook.steps.entries()) {
      const prefix = (index + 1) + '. ' + step.type + ' — ';
      let reason;
      try {
        switch (step.type) {
          case 'open': {
            const response = await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: openTimeout });
            if (!response?.ok()) throw new Error();
            reason = 'page opened';
            break;
          }
          case 'click':
            await clickTarget(page, step.selector ?? textSelector(step.text));
            reason = 'clicked';
            break;
          case 'type':
            if (step.target) await typeByLabel(page, step.target, step.text);
            else await page.locator(step.selector).fill(step.text);
            if (step.submit) await page.keyboard.press('Enter');
            reason = step.submit ? 'text entered and submitted' : 'text entered';
            break;
          case 'scroll':
            await page.evaluate(({ direction, amount }) => {
              if (direction === 'top' || direction === 'bottom') {
                window.scrollTo(0, direction === 'top' ? 0 : document.documentElement.scrollHeight);
              } else {
                const pixels = { line: 40, half: innerHeight / 2, page: innerHeight }[amount ?? 'page'];
                window.scrollBy(0, direction === 'down' ? pixels : -pixels);
              }
            }, step);
            reason = 'scrolled';
            break;
          case 'key':
            await pressKeys(page, step.keys);
            reason = 'keys pressed';
            break;
          case 'wait_for': {
            const handle = await page.waitForSelector(step.selector ?? textSelector(step.text), {
              visible: true, timeout: step.timeout_ms ?? timeout
            });
            await handle.dispose();
            reason = 'target visible';
            break;
          }
          case 'wait':
            await new Promise(resolve => setTimeout(resolve, step.seconds * 1_000));
            reason = 'waited ' + step.seconds + ' s';
            break;
          case 'say':
            log(secrets.some(secret => step.text.includes(secret)) ? '[redacted]' : step.text);
            reason = 'text printed';
            break;
          case 'login':
            reason = await login(page, step.name, env);
            break;
        }
        log(prefix + (reason.startsWith('skipped') ? reason : 'PASS (' + reason + ')'));
      } catch {
        passed = false;
        log(prefix + 'FAIL (' + failureReasons[step.type] + ')');
      }
    }
    return passed;
  } finally {
    await browser.close();
  }
}

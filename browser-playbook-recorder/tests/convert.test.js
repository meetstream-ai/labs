import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dropdownFallbackWarning, mapRecording, newTabWarning, playerControlWarning, positionWarning } from '../src/core/convert.js';
import { maxSteps } from '../src/core/playbook.js';

const fixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url), 'utf8'));
const flags = { name: 'demo', description: 'Demo' };

test('maps supported Recorder steps and reports every input in order', () => {
  const recording = fixture('recorder-steps');
  const { playbook, report } = mapRecording(recording, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://example.com/' },
    { type: 'click', text: 'Go' },
    { type: 'click', selector: 'button.next' },
    { type: 'click', text: 'Continue' },
    { type: 'type', target: 'Search', text: 'hello', submit: true },
    { type: 'type', selector: 'input.q', text: 'world' },
    { type: 'key', keys: 'Control+A' },
    { type: 'scroll', direction: 'down', amount: 'page' },
    { type: 'wait_for', text: 'Ready', timeout_ms: 1234 },
    { type: 'wait_for', selector: '#result' },
    { type: 'wait_for', selector: '#done' },
    { type: 'type', selector: 'select#size', text: 'large' },
    { type: 'scroll', direction: 'up', amount: 'line' }
  ]);
  assert.equal(report.length, recording.steps.length);
  assert.match(report[0], /dropped — Viewport/);
  for (const index of [3, 8, 9, 11, 13, 14, 16]) assert.match(report[index], /— merged/);
  assert.match(report[25], /— converted — MIA's browser has not been verified choosing dropdown options/);
  for (const index of [6, 20, 21, 22, 23, 24, 26, 27, 28, 30]) {
    assert.match(report[index], /— dropped-with-warning/);
  }
});

test('maps Space and waits with explicit default conditions', () => {
  const steps = [
    { type: 'keyDown', key: ' ' }, { type: 'keyUp', key: ' ' },
    { type: 'waitForElement', selectors: [['#ready']], count: 1, operator: '>=', visible: true }
  ];
  const { playbook, report } = mapRecording({ steps }, flags);
  assert.deepEqual(playbook.steps, [{ type: 'key', keys: 'Space' }, { type: 'wait_for', selector: '#ready' }]);
  assert.match(report[1], /merged/);
});

test('rounds medium scrolls and warns on the specified private hosts', () => {
  const hosts = ['localhost', '10.0.1.2', '172.16.0.1', '172.31.0.1', '192.168.9.4', '127.0.1.1',
    'app.local', 'app.internal', 'app.lan', 'app.corp', '[0:0:0:0:0:0:0:1]',
    '172.32.0.1', 'example.com', '[2001:db8::1]'];
  const steps = hosts.map(host => ({ type: 'navigate', url: 'http://' + host + '/' }));
  steps.push({ type: 'scroll', y: 300 });
  const { playbook, report } = mapRecording({ steps }, flags);
  assert.deepEqual(playbook.steps.at(-1), { type: 'scroll', direction: 'down', amount: 'half' });
  assert.equal(report.filter(line => line.includes('cloud browser may not reach')).length, 11);
});

test('replaces a username, password and submit click, including its redundant navigation', () => {
  const recording = fixture('recorder-login');
  const result = mapRecording(recording, { ...flags, login: 'work-login' });
  assert.deepEqual(result.playbook.steps, [
    { type: 'open', url: 'https://example.com/login' }, { type: 'login', name: 'work-login' }
  ]);
  assert.equal(result.report.filter(line => line.includes('replaced-by-login')).length, 3);
  assert.match(result.report[4], /merged/);
  for (const step of recording.steps.slice(1, 3)) {
    assert.equal(JSON.stringify(result).includes(step.value), false);
  }
});

test('replaces a sign-in Enter pair and fails closed for secrets outside sign-in', () => {
  const recording = fixture('recorder-login');
  const password = recording.steps[2].value;
  recording.steps.splice(3, 2, { type: 'keyDown', key: 'Enter' }, { type: 'keyUp', key: 'Enter' });
  const withLogin = { ...flags, login: 'work-login' };
  assert.equal(mapRecording(recording, withLogin).report.filter(line => line.includes('replaced-by-login')).length, 4);
  const safeError = error => /Logins tab.*--login/.test(error.message) && !error.message.includes(password);
  assert.throws(() => mapRecording(recording, flags), safeError);
  assert.throws(() => mapRecording({ steps: [recording.steps[2]] }, withLogin), safeError);
  assert.throws(() => mapRecording(recording, { ...withLogin, description: 'Repeated ' + password }), safeError);
});

test('matches secret fields in any selector, even unsupported frames and selectors', () => {
  for (const field of ['pass', 'passcode', 'pwd', 'PIN', 'OTP', 'pinCode', 'otpCode', 'oneTimeCode', 'loginOTPCode', 'otp1', 'otpcodeinput', 'pin2', 'secret', 'token', 'api-key']) {
    const steps = [{ type: 'change', frame: [0], selectors: [['#input'], ['xpath//' + field]], value: 'password-value' }];
    assert.throws(() => mapRecording({ steps }, { ...flags, login: 'work-login' }), /Logins tab/);
  }
});

test('rejects unmarked TOTP and card codes, even without a login or inside a login sequence', () => {
  for (const selector of ['#totp', '#cvv2']) {
    const steps = [{ type: 'change', selectors: [[selector]], value: 'synthetic-code-123' }];
    assert.throws(() => mapRecording({ steps }, flags), /Logins tab/);
  }
  const signIn = fixture('recorder-login');
  signIn.steps[2] = { ...signIn.steps[2], selectors: [['#cvv']] };
  assert.throws(() => mapRecording(signIn, { ...flags, login: 'work-login' }), /Logins tab/);
});

test('keeps redacted clicks and skips redacted changes without including their values', () => {
  const signIn = fixture('recorder-login');
  const value = 'synthetic-otp-value';
  const placeholder = { type: 'click', selectors: [['aria/Secret']], redacted: true, textEntry: true, value };
  const click = { ...placeholder, selectors: [...placeholder.selectors, ['form input']] };
  const change = { type: 'change', selectors: [['aria/Password']], value, redacted: true };
  const shipping = { type: 'change', selectors: [['#shipping_address']], value: '42 Fixture Street' };
  const steps = [...signIn.steps, placeholder, click, change, shipping];
  const options = { ...flags, login: 'work-login' };
  const result = mapRecording({ steps }, options);
  assert.deepEqual(result.playbook.steps, [
    { type: 'open', url: 'https://example.com/login' }, { type: 'login', name: 'work-login' },
    { type: 'click', selector: 'form input' }, { type: 'type', selector: '#shipping_address', text: '42 Fixture Street' }
  ]);
  assert.match(result.report[signIn.steps.length], /Skipped a redacted field click without a replayable selector/);
  assert.match(result.report[signIn.steps.length + 2], /Skipped a one-time code or card field; enter it live/);
  assert.equal(JSON.stringify(result).includes(value), false);
  assert.throws(() => mapRecording({ steps: [...steps, { ...shipping, value }] }, options),
    error => /A recorded secret appears outside the login sequence/.test(error.message) && !error.message.includes(value));
});

test('unmarked steps named Secret retain regular click and named-login conversion', () => {
  assert.deepEqual(mapRecording({ steps: [{ type: 'click', selectors: [['aria/Secret'], ['#secret-button']] }] }, flags)
    .playbook.steps, [{ type: 'click', text: 'Secret' }]);
  const signIn = fixture('recorder-login');
  signIn.steps[2] = { type: 'change', selectors: [['aria/Secret']], value: '' };
  assert.deepEqual(mapRecording(signIn, { ...flags, login: 'work-login' }).playbook.steps, [
    { type: 'open', url: 'https://example.com/login' }, { type: 'login', name: 'work-login' }
  ]);
});

test('CLI output and report files exclude recorded credentials', t => {
  const cwd = mkdtempSync(tmpdir() + '/mia-convert-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const input = fileURLToPath(new URL('./fixtures/recorder-login.json', import.meta.url));
  const args = [cli, 'convert', input, '--name', 'demo', '--description', 'Example'];
  const secret = fixture('recorder-login').steps[2].value;
  const denied = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /Logins tab/);
  assert.equal((denied.stdout + denied.stderr).includes(secret), false);
  assert.deepEqual(readdirSync(cwd), []);

  const converted = spawnSync(process.execPath, [...args, '--login', 'work-login'], { cwd, encoding: 'utf8' });
  assert.equal(converted.status, 0, converted.stderr);
  const report = readFileSync(cwd + '/playbook.report.txt', 'utf8');
  const playbook = readFileSync(cwd + '/playbook.json', 'utf8');
  assert.equal(converted.stdout.replace(/\r\n/g, '\n'), report);
  assert.match(report, /replaced-by-login/);
  assert.equal((playbook + report + converted.stderr).includes(secret), false);
});

const secretNames = ['userpin', 'newpin', 'cardpin', 'mfaotp', 'smsotp', 'mfa_code', 'auth_code', '2fa_code', 'code', 'cvv2', 'totpCode'];
const plainNames = ['shipping_address', 'spinner', 'opinion', 'zipcode', 'postal_code', 'promo_code', 'coupon_code'];

test('rejects lowercase PIN/OTP compounds and generic code fields but converts look-alikes', () => {
  for (const name of [...secretNames.map(name => '#' + name), 'aria/Enter the 6-digit code', 'aria/Code', 'input#code', '[name="code"]']) {
    assert.throws(() => mapRecording({ steps: [{ type: 'change', selectors: [[name]], value: '4821' }] }, flags), /Logins tab/, name);
  }
  for (const name of plainNames) {
    assert.deepEqual(mapRecording({ steps: [{ type: 'change', selectors: [['#' + name]], value: '4821' }] }, flags).playbook.steps,
      [{ type: 'type', selector: '#' + name, text: '4821' }]);
  }
});

test('CLI import of an unmarked newpin change throws the secret error', t => {
  const cwd = mkdtempSync(tmpdir() + '/mia-convert-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const input = cwd + '/newpin.json';
  writeFileSync(input, JSON.stringify({ steps: [{ type: 'change', selectors: [['#newpin']], value: '4821' }] }));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'convert', input, '--name', 'demo', '--description', 'Example'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Logins tab/);
  assert.equal((result.stdout + result.stderr).includes('4821'), false);
});

test('opens the destination of a navigating link click that is only identified by position', () => {
  const { playbook } = mapRecording({ title: 'menu', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'click', selectors: [['aria/Webcasts'], ['nav > div > a:nth-of-type(2)']], preferCss: true, offsetX: 1, offsetY: 1,
      assertedEvents: [{ type: 'navigation', url: 'https://example.com/webcasts' }] },
    { type: 'navigate', url: 'https://example.com/webcasts', fromClick: true },
    { type: 'click', selectors: [['nav > div > a:nth-of-type(3)']], offsetX: 1, offsetY: 1 }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://example.com/' },
    { type: 'open', url: 'https://example.com/webcasts' },
    { type: 'click', selector: 'nav > div > a:nth-of-type(3)' }
  ]);
});

test('a positional click on an element inside a link opens the link destination', () => {
  const { playbook } = mapRecording({ title: 'menu', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'click', selectors: [['nav > a:nth-of-type(2) > span']], preferCss: true, offsetX: 1, offsetY: 1,
      assertedEvents: [{ type: 'navigation', url: 'https://example.com/webcasts' }] },
    { type: 'navigate', url: 'https://example.com/webcasts', fromClick: true }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://example.com/' },
    { type: 'open', url: 'https://example.com/webcasts' }
  ]);
});

test('a positional form submit that navigates stays a click', () => {
  const { playbook } = mapRecording({ title: 'form', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'click', selectors: [['form > button:nth-of-type(2)']], preferCss: true, offsetX: 1, offsetY: 1,
      assertedEvents: [{ type: 'navigation', url: 'https://example.com/done' }] },
    { type: 'navigate', url: 'https://example.com/done', fromClick: true }
  ] }, flags);
  assert.deepEqual(playbook.steps.map(step => step.type), ['open', 'click']);
});

test('an icon-only play toggle saved by its own class is a plain click without a warning', () => {
  // dreamteam.ai/product: <a role=button aria-label="Pause" aria-pressed href="#" class="product-walk_pause w-inline-block">
  const { playbook, report } = mapRecording({ title: 'video', steps: [
    { type: 'navigate', url: 'https://www.dreamteam.ai/product' },
    { type: 'click', selectors: [['aria/Play'], ['a.product-walk_pause']], preferCss: true },
    { type: 'click', selectors: [['aria/Play this again'], ['a[aria-label="Play this again"]']], preferCss: true }
  ] }, flags);
  assert.deepEqual(playbook.steps.slice(1), [
    { type: 'click', selector: 'a.product-walk_pause' },
    { type: 'click', selector: 'a[aria-label="Play this again"]' }
  ]);
  assert.deepEqual(report.slice(1), ['2. click — converted', '3. click — converted']);
});

test('a video player control in a shadow root keeps its state-free selector and warns MIA cannot click it', () => {
  // dreamteam.ai: Video.js <media-mute-button aria-label="Mute" id="vjs-…-trigger"> inside <video-skin>'s shadow root.
  const { playbook, report } = mapRecording({ title: 'video', steps: [
    { type: 'navigate', url: 'https://www.dreamteam.ai/blog/introducing-dreamteam' },
    { type: 'click', selectors: [['aria/Mute'], ['media-mute-button']], preferCss: true, playerControl: true },
    { type: 'click', selectors: [['aria/Save'], ['button']], preferCss: true }
  ] }, flags);
  assert.deepEqual(playbook.steps.slice(1), [
    { type: 'click', selector: 'media-mute-button' },
    { type: 'click', selector: 'button' }
  ]);
  assert.equal(report[1], '2. click — converted — ' + playerControlWarning);
  assert.equal(report[2], '3. click — converted');
});

test('a click saved only by its position on the page warns that MIA may not find it', () => {
  const { playbook, report } = mapRecording({ title: 'video', steps: [
    { type: 'navigate', url: 'https://www.dreamteam.ai/product' },
    { type: 'click', selectors: [['aria/Play'], ['section:nth-of-type(3) > div > a:nth-of-type(1)']], preferCss: true },
    { type: 'click', selectors: [['aria/Go'], ['text/Go'], ['section:nth-of-type(3) > button']] }
  ] }, flags);
  assert.deepEqual(playbook.steps.slice(1), [
    { type: 'click', selector: 'section:nth-of-type(3) > div > a:nth-of-type(1)' },
    { type: 'click', text: 'Go' }
  ]);
  assert.equal(report[1], '2. click — converted — ' + positionWarning);
  assert.equal(report[2], '3. click — converted');
});

test('a position inside a quoted attribute value or escaped text is not a position-only click', () => {
  const { playbook, report } = mapRecording({ title: 'rule', steps: [
    { type: 'navigate', url: 'https://example.test/' },
    { type: 'click', selectors: [['button[data-rule=":nth-of-type(odd)"]']], preferCss: true },
    { type: 'click', selectors: [[String.raw`button.a\:nth-of-type\(2\)`]], preferCss: true },
    { type: 'click', selectors: [['ul > li:nth-of-type(2) > button[data-rule="x"]']], preferCss: true }
  ] }, flags);
  assert.equal(playbook.steps.length, 4);
  assert.equal(report[1], '2. click — converted');
  assert.equal(report[2], '3. click — converted');
  assert.equal(report[3], '4. click — converted — ' + positionWarning);
});

test('a click that opened a new tab to an unknown page keeps the click with a one-tab warning', () => {
  const { playbook, report } = mapRecording({ title: 'popup', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'click', selectors: [['aria/Open report'], ['#report']], opensTab: true },
    { type: 'click', selectors: [['aria/Next'], ['#next']] }
  ] }, flags);
  assert.deepEqual(playbook.steps.slice(1), [{ type: 'click', text: 'Open report' }, { type: 'click', text: 'Next' }]);
  assert.equal(report[1], '2. click — converted — ' + newTabWarning);
  assert.equal(report[2], '3. click — converted');
});

test('a native dropdown choice becomes click, Home, ArrowDown and Enter, merging the clicks that opened it', () => {
  // the-internet /dropdown: a disabled placeholder at 0, then Option 1 and Option 2.
  const select = { selectors: [['select#dropdown']], offsetX: 1, offsetY: 1 };
  const { playbook, report } = mapRecording({ title: 'dropdown', steps: [
    { type: 'navigate', url: 'https://the-internet.herokuapp.com/dropdown' },
    { type: 'click', ...select },
    { type: 'change', selectors: [['select#dropdown']], value: 'Option 2', option: { index: 2, count: 3, enabledBefore: 1 } },
    { type: 'click', ...select }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://the-internet.herokuapp.com/dropdown' },
    { type: 'click', selector: 'select#dropdown' },
    { type: 'key', keys: 'Home' },
    { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'Enter' }
  ]);
  assert.match(report[1], /— merged — Opening the dropdown is part of choosing the option\./);
  assert.match(report[3], /— merged — Opening the dropdown is part of choosing the option\./);
  assert.match(report[2], /— converted — saved as keyboard steps \(click, Home, ↓ ×1, Enter\)\.$/);
});

test('a dropdown choice counts only enabled options and falls back to a type step past 30 arrows', () => {
  const choose = option => mapRecording({ title: 'dropdown', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'change', selectors: [['select#size']], value: 'Large', option }
  ] }, flags);
  // Options: Small, (disabled) Medium, Large: Home lands on Small, one ArrowDown skips Medium.
  const skipped = choose({ index: 2, count: 3, enabledBefore: 1 });
  assert.deepEqual(skipped.playbook.steps.slice(1).map(step => step.keys ?? step.type), ['click', 'Home', 'ArrowDown', 'Enter']);
  assert.match(skipped.report[1], /— converted — saved as keyboard steps \(click, Home, ↓ ×1, Enter\)\.$/);
  const first = choose({ index: 0, count: 3, enabledBefore: 0 });
  assert.deepEqual(first.playbook.steps.slice(1).map(step => step.keys ?? step.type), ['click', 'Home', 'Enter']);
  assert.match(first.report[1], /↓ ×0, Enter/);
  const long = choose({ index: 31, count: 40, enabledBefore: 31 });
  assert.deepEqual(long.playbook.steps.slice(1), [{ type: 'type', selector: 'select#size', text: 'Large' }]);
  assert.match(long.report[1], /MIA's browser has not been verified choosing dropdown options/);
  const twice = mapRecording({ title: 'dropdown', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'change', selectors: [['select#size']], value: 'Small', option: { index: 0, count: 3, enabledBefore: 0 } },
    { type: 'change', selectors: [['select#size']], value: 'Large', option: { index: 2, count: 3, enabledBefore: 1 } }
  ] }, flags);
  assert.deepEqual(twice.playbook.steps.slice(1).map(step => step.keys ?? step.type), ['click', 'Home', 'ArrowDown', 'Enter']);
  assert.match(twice.report[1], /— merged — A later choice in the same dropdown replaces this one./);
});

test('over the step limit, the longest keyboard dropdown choice falls back to a type step until it fits', () => {
  const choose = (id, value, arrows) =>
    ({ type: 'change', selectors: [[`select#${id}`]], value, option: { index: arrows, count: 40, enabledBefore: arrows } });
  const fillers = Array.from({ length: 17 }, (_, i) => ({ type: 'click', selectors: [[`button#b${i}`]], offsetX: 1, offsetY: 1 }));
  // open (1) + day ↓30 (33) + month ↓28 (31) + 17 clicks = 82 steps; turning day back gives exactly 50.
  const { playbook, report } = mapRecording({ title: 'form', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    choose('day', '31', 30),
    choose('month', 'November', 28),
    ...fillers
  ] }, flags);
  assert.equal(playbook.steps.length, maxSteps);
  assert.deepEqual(playbook.steps[1], { type: 'type', selector: 'select#day', text: '31' });
  assert.deepEqual(playbook.steps.slice(2, 4), [{ type: 'click', selector: 'select#month' }, { type: 'key', keys: 'Home' }]);
  assert.match(report[1], new RegExp(`— converted — ${dropdownFallbackWarning.replace(/[.()]/g, '\$&')}$`));
  assert.match(report[2], /— converted — saved as keyboard steps \(click, Home, ↓ ×28, Enter\)\.$/);
});

test('every dropdown that falls back to a type step is listed by its playbook position', () => {
  const choose = (id, value, arrows) =>
    ({ type: 'change', selectors: [[`select#${id}`]], value, option: { index: arrows, count: 40, enabledBefore: arrows } });
  const fillers = Array.from({ length: 20 }, (_, i) => ({ type: 'click', selectors: [[`button#b${i}`]], offsetX: 1, offsetY: 1 }));
  // open (1) + day ↓30 (33) + month ↓28 (31) + 20 clicks = 85; turning day back gives 53, so month turns back too.
  const { playbook, report, fallbacks } = mapRecording({ title: 'form', steps: [
    { type: 'navigate', url: 'https://example.com/' }, choose('day', '31', 30), choose('month', 'November', 28), ...fillers
  ] }, flags);
  assert.deepEqual(fallbacks, [1, 2]);
  assert.deepEqual(fallbacks.map(index => playbook.steps[index].selector), ['select#day', 'select#month']);
  assert.ok(report[1].endsWith(dropdownFallbackWarning) && report[2].endsWith(dropdownFallbackWarning));
  const under = mapRecording({ title: 'form', steps: [{ type: 'navigate', url: 'https://example.com/' }, choose('day', '31', 30)] }, flags);
  assert.deepEqual(under.fallbacks, []);
  assert.ok(under.report[1].endsWith('— converted — saved as keyboard steps (click, Home, ↓ ×30, Enter).'));
});

test('under the step limit, keyboard dropdown choices stay keyboard steps', () => {
  const { playbook, report } = mapRecording({ title: 'form', steps: [
    { type: 'navigate', url: 'https://example.com/' },
    { type: 'change', selectors: [['select#day']], value: '31', option: { index: 30, count: 31, enabledBefore: 30 } }
  ] }, flags);
  assert.equal(playbook.steps.length, 34);
  assert.equal(playbook.steps.filter(step => step.type === 'type').length, 0);
  assert.doesNotMatch(report.join('\n'), /stay within/);
});

test('a repeated choice in one dropdown keeps only the last, across keyboard and type forms', () => {
  const clicks = Array.from({ length: 49 }, (_, i) => ({ type: 'click', selectors: [[`button#b${i}`]], offsetX: 1, offsetY: 1 }));
  const choose = (value, enabledBefore) =>
    ({ type: 'change', selectors: [['select#size']], value, option: { index: enabledBefore, count: 40, enabledBefore } });
  const { playbook, report } = mapRecording({ title: 'form', steps: [...clicks, choose('Small', 1), choose('Huge', 31)] }, flags);
  assert.equal(playbook.steps.length, maxSteps);
  assert.deepEqual(playbook.steps.at(-1), { type: 'type', selector: 'select#size', text: 'Huge' });
  assert.equal(playbook.steps.filter(step => step.selector === 'select#size').length, 1);
  assert.match(report[49], /— merged — A later choice in the same dropdown replaces this one\./);
});

test('a dropdown choice is replaced by identity when a released modifier inserts a step before it', () => {
  const { playbook, report } = mapRecording({ title: 'form', steps: [
    { type: 'keyDown', key: 'Shift' },
    { type: 'change', selectors: [['input#city']], value: 'BOSTON' },
    { type: 'change', selectors: [['select#size']], value: 'Small', option: { index: 0, count: 3, enabledBefore: 0 } },
    { type: 'keyUp', key: 'Shift' },
    { type: 'change', selectors: [['select#size']], value: 'Large', option: { index: 1, count: 3, enabledBefore: 1 } }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'key', keys: 'Shift' },
    { type: 'type', selector: 'input#city', text: 'BOSTON' },
    { type: 'click', selector: 'select#size' },
    { type: 'key', keys: 'Home' },
    { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'Enter' }
  ]);
  assert.match(report[1], /— converted/);
  assert.match(report[2], /— merged — A later choice in the same dropdown replaces this one\./);
});

test('a native select choice becomes a type step with the option label; custom dropdowns are still dropped', () => {
  const { playbook, report } = mapRecording({ steps: [
    { type: 'navigate', url: 'https://example.com/dropdown' },
    { type: 'change', selectors: [['aria/Choose[role="combobox"]'], ['select#dropdown']], value: 'Option 1' },
    { type: 'change', selectors: [['div[role=combobox]']], value: 'Custom' },
    { type: 'change', selectors: [['select#empty']], value: '' }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://example.com/dropdown' },
    { type: 'type', selector: 'select#dropdown', text: 'Option 1' }
  ]);
  assert.match(report[1], /converted — MIA's browser has not been verified choosing dropdown options/);
  assert.match(report[2], /dropped-with-warning — Select changes are unsupported\./);
  assert.match(report[3], /dropped-with-warning — Expected a dropdown choice\./);
});

test('a navigating click followed by scrolls does not get an extra open step', () => {
  const { playbook, report } = mapRecording({ steps: [
    { type: 'navigate', url: 'https://example.com/catalogue' },
    { type: 'click', selectors: [['aria/next']], assertedEvents: [{ type: 'navigation', url: 'https://example.com/page-2' }] },
    { type: 'scroll', x: 0, y: 700 },
    { type: 'navigate', url: 'https://example.com/page-2' },
    { type: 'scroll', x: 0, y: 0 },
    { type: 'navigate', url: 'https://example.com/elsewhere' }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'https://example.com/catalogue' },
    { type: 'click', text: 'next' },
    { type: 'scroll', direction: 'down', amount: 'page' },
    { type: 'scroll', direction: 'up', amount: 'page' },
    { type: 'open', url: 'https://example.com/elsewhere' }
  ]);
  assert.match(report[3], /merged — The preceding click already navigates\./);
});

test('consecutive changes to one field keep only the final text', () => {
  const field = [['input#search']];
  const { playbook, report } = mapRecording({ steps: [
    { type: 'change', selectors: field, value: 'Ch' },
    { type: 'scroll', x: 0, y: 300 },
    { type: 'change', selectors: field, value: 'Chrome extension' },
    { type: 'keyDown', key: 'Enter' },
    { type: 'keyUp', key: 'Enter' },
    { type: 'change', selectors: [['input#other']], value: 'a' },
    { type: 'click', selectors: [['button.go']] },
    { type: 'change', selectors: [['input#other']], value: 'b' }
  ] }, flags);
  assert.deepEqual(playbook.steps, [
    { type: 'scroll', direction: 'down', amount: 'half' },
    { type: 'type', selector: 'input#search', text: 'Chrome extension', submit: true },
    { type: 'type', selector: 'input#other', text: 'a' },
    { type: 'click', selector: 'button.go' },
    { type: 'type', selector: 'input#other', text: 'b' }
  ]);
  assert.match(report[0], /merged — A later change to the same field replaces this text\./);
});

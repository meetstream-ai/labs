import assert from 'node:assert/strict';
import test from 'node:test';
import { mapRecording } from '../../src/core/convert.js';
import { validatePlaybook } from '../../src/core/playbook.js';
import { isSecret, isSignInPassword, makeStep, safeHref } from '../lib/recorder.js';
import { convertForReview } from '../lib/review.js';

const user = { accessibleName: 'Email', css: '#username' };
const password = { type: 'password', css: '#entry' };
const submit = { accessibleName: 'Sign in', text: 'Sign in', css: 'button' };

test('builds click and change steps with ordered selectors', () => {
  assert.deepEqual(makeStep({ type: 'click', field: { ...submit, text: '  Continue  now ' } }), {
    type: 'click', selectors: [['aria/Sign in'], ['text/Continue now'], ['button']]
  });
  assert.deepEqual(makeStep({ type: 'change', field: user, value: 'demo@example.com' }), {
    type: 'change', selectors: [['aria/Email'], ['#username']], value: 'demo@example.com'
  });
  assert.deepEqual(makeStep({ type: 'click', field: { css: '#icon' } }), {
    type: 'click', selectors: [['#icon']]
  });
});

test('creates blank secret changes without accessing the passed value', () => {
  const otherSecrets = [{ name: 'pwd' }, { accessibleName: 'API key' }, { css: '#auth-token' },
    { placeholder: 'Passcode' }, { id: 'pin' }, { autocomplete: 'one-time-code' },
    { type: 'password', autocomplete: 'section-login one-time-code' }, { autocomplete: 'cc-number' },
    { type: 'password', autocomplete: 'cc-csc' }];
  for (const [field, selector] of [[password, 'aria/Password'], ...otherSecrets.map(field => [field, 'aria/Secret'])]) {
    assert.deepEqual(makeStep({ type: 'change', field, value: 'fixture-secret' }), {
      type: 'change', selectors: [[selector]], value: '', ...(selector === 'aria/Secret' ? { redacted: true } : {})
    });
    assert.doesNotThrow(() => makeStep({ type: 'change', field, get value() { throw Error('value read'); } }));
    assert.equal(makeStep({ type: 'keyDown', key: 'x', ctrl: true, field }), undefined);
  }
});

test('classifies masked fields by secret tokens and phrases', () => {
  for (const attributes of [
    { placeholder: 'Passcode' }, { accessibleName: 'Security password' },
    { name: 'discard_pw' }, { id: 'Reset code' }
  ]) {
    assert.equal(isSignInPassword({ ...attributes, type: 'password' }), true, JSON.stringify(attributes));
  }
  for (const attributes of [
    { name: 'cvv' }, { name: 'otp' }, { autocomplete: 'one-time-code' }, { name: 'pin' },
    { name: 'otpCode' }, { id: 'pinCode' }, { name: 'loginOTPCode' },
    { id: 'pin_code' }, { accessibleName: 'Card security code' }, { placeholder: 'Verification code' },
    { id: 'totp' }, { name: 'cvv2' }, { name: 'cvc2' }
  ]) {
    const field = { ...attributes, type: 'password' };
    assert.equal(isSignInPassword(field), false, JSON.stringify(attributes));
    assert.equal(isSecret(field), true);
  }
  for (const name of ['otpCode', 'pinCode', 'oneTimeCode', 'loginOTPCode', 'pincode', 'otp1', 'otpcodeinput', 'pin2', 'totp', 'cvv2']) {
    assert.deepEqual(makeStep({ type: 'change', field: { type: 'text', name }, value: 'fixture-code' }),
      { type: 'change', selectors: [['aria/Secret']], value: '', redacted: true });
  }
  assert.equal(isSecret({ type: 'text', name: 'shipping_address', css: '#shipping_address' }), false);
});

test('uses the same target for an inferred wait and its click', () => {
  const textOnly = makeStep({ type: 'click', field: { text: 'Export CSV' }, waitForTarget: true });
  const rowButton = makeStep({ type: 'click', field: { ...submit, text: 'Edit', css: 'tr:nth-child(2) button' },
    preferCss: true, waitForTarget: true });
  const { playbook } = mapRecording({ steps: [textOnly, rowButton] }, { name: 'wait-targets', description: '' });
  assert.deepEqual(playbook.steps, [
    { type: 'wait_for', text: 'Export CSV' },
    { type: 'click', text: 'Export CSV' },
    { type: 'wait_for', selector: 'tr:nth-child(2) button' },
    { type: 'click', selector: 'tr:nth-child(2) button' }
  ]);
});

test('flags a click on a media player control', () => {
  assert.deepEqual(makeStep({ type: 'click', field: { accessibleName: 'Mute', css: 'media-mute-button' }, preferCss: true, playerControl: true }),
    { type: 'click', selectors: [['aria/Mute'], ['media-mute-button']], preferCss: true, playerControl: true });
  assert.equal('playerControl' in makeStep({ type: 'click', field: { text: 'Go' } }), false);
});

test('marks a click on a redacted field separately from an ordinary Secret button', () => {
  assert.deepEqual(makeStep({ type: 'click', field: { autocomplete: 'one-time-code', control: true } }), {
    type: 'click', selectors: [['aria/Secret']], redacted: true
  });
  const target = makeStep({ type: 'click', field: { type: 'secret', css: 'form input' } });
  assert.deepEqual(target, { type: 'click', selectors: [['aria/Secret'], ['form input']], redacted: true });
  const button = makeStep({ type: 'click', field: { accessibleName: 'Secret', css: '#secret', control: false } });
  assert.deepEqual(button, { type: 'click', selectors: [['aria/Secret'], ['#secret']] });
});

test('records paired navigation keys and shortcuts, avoiding normal typing and AltGraph', () => {
  for (const type of ['keyDown', 'keyUp']) {
    for (const key of ['Enter', 'Tab', 'Control', 'F2']) assert.deepEqual(makeStep({ type, key }), { type, key });
    assert.deepEqual(makeStep({ type, key: 'a', ctrl: true }), { type, key: 'a' });
    assert.deepEqual(makeStep({ type, key: 'Enter', field: password }), { type, key: 'Enter' });
    assert.equal(makeStep({ type, key: 'a' }), undefined);
    assert.equal(makeStep({ type, key: 'q', ctrl: true, alt: true, altGraph: true }), undefined);
  }
});

test('records page and element scrolls, rejecting invalid coordinates', () => {
  assert.deepEqual(makeStep({ type: 'scroll', x: 0, y: 320 }), { type: 'scroll', x: 0, y: 320 });
  assert.deepEqual(makeStep({ type: 'scroll', x: 4, y: 90, field: { css: '#list' } }), {
    type: 'scroll', x: 4, y: 90, selectors: [['#list']]
  });
  assert.equal(makeStep({ type: 'scroll', x: 0, y: Infinity }), undefined);
});

test('records HTTP navigation and drops credentials and secret URL parameters', () => {
  assert.deepEqual(makeStep({ type: 'navigate', url: 'http://alice:fixture-secret@example.test/next?q=hi&token=fixture-secret' }),
    { type: 'navigate', url: 'http://example.test/next?q=hi' });
  assert.deepEqual(makeStep({ type: 'navigate',
    url: 'https://example.test/?otpCode=fixture-code&pinCode=fixture-pin&oneTimeCode=fixture-other' +
      '&otp1=fixture-digit&otpcodeinput=fixture-compact&shipping=express' }),
    { type: 'navigate', url: 'https://example.test/?shipping=express' });
  assert.deepEqual(makeStep({ type: 'navigate', afterSecret: true, url: 'http://example.test/next?q=fixture-secret#fixture-secret' }),
    { type: 'navigate', url: 'http://example.test/next' });
  assert.equal(makeStep({ type: 'navigate', url: 'chrome://extensions' }), undefined);
});

test('converts Recorder steps to a valid playbook with one login and a private URL warning', () => {
  const steps = [
    { type: 'navigate', url: 'http://localhost:8888/' },
    { type: 'change', field: user, value: 'demo@example.com' },
    { type: 'change', field: password, value: 'fixture-secret' },
    { type: 'click', field: submit },
    { type: 'scroll', x: 0, y: 320 }
  ].map(makeStep);
  const { playbook, report } = mapRecording({ title: 'Demo', steps }, { name: 'demo', description: '', login: 'example' });
  assert.equal(validatePlaybook(playbook), playbook);
  assert.deepEqual(playbook.steps, [
    { type: 'open', url: 'http://localhost:8888/' }, { type: 'login', name: 'example' },
    { type: 'scroll', direction: 'down', amount: 'half' }
  ]);
  assert.match(report[0], /cloud browser may not reach/);
  assert.throws(() => mapRecording({ steps }, { name: 'demo', description: '' }), /Secret recorded/);
});

test('review collapses recorded focus actions and an Enter submit into a login', () => {
  const steps = [
    { type: 'navigate', url: 'https://example.test/' },
    { type: 'click', field: user },
    { type: 'change', field: user, value: 'demo@example.com' },
    { type: 'keyDown', key: 'Tab', field: user },
    { type: 'keyUp', key: 'Tab', field: password },
    { type: 'click', field: password },
    { type: 'change', field: password, value: 'fixture-secret' },
    { type: 'keyDown', key: 'Enter', field: password },
    { type: 'keyUp', key: 'Enter', field: password }
  ].map(makeStep);
  const result = convertForReview({ steps }, 'example');
  assert.deepEqual(result.steps, [{ type: 'open', url: 'https://example.test/' }, { type: 'login', name: 'example' }]);
  assert.equal(result.report.length, steps.length);
  assert.match(result.report[4], /^5\. keyUp.*replaced-by-login/);
});

const secretNames = ['userpin', 'newpin', 'cardpin', 'mfaotp', 'smsotp', 'mfa_code', 'auth_code', '2fa_code', 'code', 'cvv2', 'totpCode'];
const plainNames = ['shipping_address', 'spinner', 'opinion', 'zipcode', 'postal_code', 'promo_code', 'coupon_code'];

test('classifies lowercase PIN/OTP compounds and generic code fields as other secrets', () => {
  for (const name of secretNames) {
    assert.equal(isSecret({ type: 'text', name, css: '#' + name }), true, name);
    assert.equal(isSignInPassword({ type: 'password', name }), false, name);
  }
  const label = { accessibleName: 'Enter the 6-digit code' };
  assert.equal(isSecret({ ...label, type: 'text' }), true);
  assert.equal(isSignInPassword({ ...label, type: 'password' }), false);
  for (const name of plainNames) assert.equal(isSecret({ type: 'text', name, css: '#' + name }), false, name);
  for (const field of [{ placeholder: 'Passcode' }, { accessibleName: 'Security password' }, { name: 'discard_pw' }, { name: 'password' }]) {
    assert.equal(isSignInPassword({ ...field, type: 'password' }), true, JSON.stringify(field));
  }
  assert.deepEqual(makeStep({ type: 'navigate', url: 'https://example.test/?newpin=1&mfa_code=2&smsotp=3&zipcode=4' }),
    { type: 'navigate', url: 'https://example.test/?zipcode=4' });
});

test('link hrefs carrying secrets stay out of selectors', () => {
  assert.equal(safeHref('/settings?page=2', 'https://example.test/a'), true);
  assert.equal(safeHref('/reset?password=hunter2', 'https://example.test/a'), false);
  assert.equal(safeHref('/cb#access_token=abc', 'https://example.test/a'), false);
  assert.equal(safeHref('https://user:pw@example.test/', 'https://example.test/a'), false);
  assert.equal(safeHref('javascript:void(0)', 'https://example.test/a'), false);
  // After a secret is typed, a password can sit under any parameter name.
  assert.equal(safeHref('/next?state=hunter2', 'https://example.test/a', true), false);
  assert.equal(safeHref('/next', 'https://example.test/a', true), true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { makeStep } from '../lib/recorder.js';
import { draftDescription, nextDescription } from '../lib/describe.js';

const recording = {
  titles: ['Acme Dashboard', 'Q3 Sales Report'],
  steps: [
    { type: 'navigate', url: 'https://app.acme.test/home' },
    { type: 'click', selectors: [['aria/Reports'], ['#reports']] },
    { type: 'click', selectors: [['text/Sales'], ['a.sales']] },
    { type: 'click', selectors: [['aria/Q3'], ['#q3']] },
    { type: 'click', selectors: [['aria/Export'], ['#export']] }
  ]
};

test('drafts when-to-run text from name, first title and main clicks', () => {
  assert.equal(draftDescription(recording, { name: 'sales_report-q3' }),
    'Run when someone asks to see sales report q3. Shows Acme Dashboard, then Reports → Sales → Q3.');
  assert.equal(draftDescription({ steps: recording.steps.slice(0, 1) }, {}),
    'Run when someone asks to see app.acme.test. Shows app.acme.test.');
  assert.match(draftDescription(recording, {}), /^Run when someone asks to see Acme Dashboard\. Shows Acme Dashboard,/);
});

test('keeps the draft under 200 characters', () => {
  const long = 'x'.repeat(300);
  const draft = draftDescription({ titles: [long], steps: [{ type: 'click', selectors: [[`aria/${long}`]] }] }, { name: long });
  assert(draft.length < 200, `length ${draft.length}`);
});

test('never includes typed values or secret field text', () => {
  const email = { accessibleName: 'Search', css: '#q' };
  const password = { type: 'password', css: '#pw' };
  const steps = [
    { type: 'navigate', url: 'https://shop.test/' },
    makeStep({ type: 'click', field: email }),
    makeStep({ type: 'change', field: email, value: 'blue widgets' }),
    makeStep({ type: 'click', field: password }),
    makeStep({ type: 'change', field: password, value: 'hunter2' }),
    makeStep({ type: 'click', field: { accessibleName: 'Results for blue widgets', css: 'h1' } }),
    makeStep({ type: 'click', field: { accessibleName: 'Cart', css: '#cart' } }),
    makeStep({ type: 'click', field: { accessibleName: 'Checkout', css: '#go' } })
  ];
  const draft = draftDescription({ titles: ['blue widgets - Shop', 'Shop'], steps }, { name: 'shop' });
  assert.equal(draft, 'Run when someone asks to see shop. Shows Shop, then Cart → Checkout.');
  assert.doesNotMatch(draft, /blue widgets|hunter2|password/i);
});

test('does not overwrite a description the person wrote', () => {
  assert.equal(nextDescription('Use for the weekly demo', true, 'draft'), 'Use for the weekly demo');
  assert.equal(nextDescription('', true, 'draft'), 'draft');
  assert.equal(nextDescription('old draft', false, 'draft'), 'draft');
});

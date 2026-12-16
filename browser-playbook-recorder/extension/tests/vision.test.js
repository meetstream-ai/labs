import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldWarnAboutVision } from '../lib/vision.js';

test('warns for unrecognized models and leaves missing model metadata alone', () => {
  for (const [provider, model] of [
    ['openai', 'gpt-4o'], ['openai', 'gpt-4o-mini'], ['openai', 'gpt-4.1'],
    ['openai', 'gpt-4.1-mini'], ['openai', 'gpt-5.2'], ['anthropic', 'claude-sonnet-4'],
    ['google', 'gemini-2.5-pro'], ['xai', 'grok-4'], ['xai', 'grok-4-fast']
  ]) {
    assert.equal(shouldWarnAboutVision({ Model: { provider, model } }), false, model);
  }
  for (const model of ['gpt-4', 'gpt-4.10', 'gpt-50', 'grok-3', 'claude', 'unknown', '']) {
    assert.equal(shouldWarnAboutVision({ Model: { provider: 'openai', model } }), true, model);
  }
  assert.equal(shouldWarnAboutVision({ Model: { provider: 'openai' } }), true);
  assert.equal(shouldWarnAboutVision({}), false);
  assert.equal(shouldWarnAboutVision({ Model: null }), false);
  assert.equal(shouldWarnAboutVision(undefined), false);
});

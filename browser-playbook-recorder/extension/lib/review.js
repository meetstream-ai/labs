import { mapRecording } from '../core/convert.js';
import { isSecret } from './recorder.js';

export const privateWarning = "MIA's cloud browser may not reach this site";

const matches = (step, pattern) => step?.selectors?.flat().some(selector => pattern.test(selector));
const isPassword = step => step?.selectors?.flat().some(selector => isSecret({ css: selector }));
const isFocusAction = step => (step?.type === 'click' && step.selectors?.[0]?.[0] === 'aria/Password') ||
  ((step?.type === 'keyDown' || step?.type === 'keyUp') && step.key === 'Tab');

export function convertForReview(recording, login) {
  // Remove only focus actions around a recognized login. Leave stripSecrets in
  // charge of matching the username, secret change, and submit.
  const ignored = new Set();
  if (login) {
    const { steps } = recording;
    steps.forEach((step, index) => {
      if (step.type !== 'change' || !isPassword(step)) return;
      let before = index - 1;
      let after = index + 1;
      while (isFocusAction(steps[before])) before--;
      while (isFocusAction(steps[after])) after++;
      if (steps[before]?.type !== 'change' ||
          !matches(steps[before], /user(?:name|.?id)?|e.?mail|login|account/i)) return;
      if (steps[before - 1]?.type === 'click' &&
          JSON.stringify(steps[before - 1].selectors) === JSON.stringify(steps[before].selectors)) {
        ignored.add(before - 1);
      }
      for (let i = before + 1; i < after; i++) {
        if (i !== index) ignored.add(i);
      }
    });
  }
  const indexes = [];
  const steps = recording.steps.filter((_, index) => {
    if (ignored.has(index)) return false;
    indexes.push(index);
    return true;
  });
  const converted = mapRecording({ ...recording, steps }, { name: 'draft', description: '', login });
  const report = recording.steps.map((step, index) => ignored.has(index)
    ? `${index + 1}. ${step.type} — replaced-by-login — Login field focus.` : '');
  converted.report.forEach((line, index) => {
    report[indexes[index]] = line.replace(/^\d+\./, `${indexes[index] + 1}.`);
  });
  return { steps: converted.playbook.steps, report, fallbacks: converted.fallbacks };
}

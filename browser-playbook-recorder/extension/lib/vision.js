const visionFamily = /^(?:(?:gpt-4o|gpt-4\.1|gpt-5|grok-4)(?:$|[-.])|(?:claude|gemini)-.+)/i;

export function shouldWarnAboutVision(agent) {
  const model = agent?.Model;
  // Recognize model families independently of which provider serves them.
  return model != null && !(typeof model.model === 'string' && visionFamily.test(model.model.trim()));
}

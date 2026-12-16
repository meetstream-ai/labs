const botsEndpoint = 'https://api.meetstream.ai/api/v1/bots';
const roomPattern = /^https:\/\/meet\.google\.com(?::443)?\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?(?:[?#][^\r\n]*)?$/i;
// Zoom and Teams links are recognised only to say that MIA's browser cannot join them.
const otherPlatform = /^https:\/\/(?:(?:[a-z0-9-]+\.)?zoom\.us|teams\.microsoft\.com|teams\.live\.com)(?::443)?\//i;
export const meetOnly = "MIA's browser joins Google Meet only.";

// Returns the meeting code and the link MeetStream needs to join.
export function parseMeeting(value) {
  if (typeof value !== 'string') return;
  const match = roomPattern.exec(value.trim());
  if (!match) return;
  const code = match[1].toLowerCase();
  return { code, link: `https://meet.google.com/${code}` };
}

export function meetingCode(value) {
  return parseMeeting(value)?.code;
}

export function meetingTabCode(tab) {
  const code = meetingCode(tab.url);
  return !tab.pendingUrl || meetingCode(tab.pendingUrl) === code ? code : undefined;
}

export function resolveMeeting(source, tabs) {
  if (source?.kind === 'link') {
    const meeting = parseMeeting(source.value);
    if (meeting) return meeting.link;
    throw new Error(otherPlatform.test(source.value?.trim() ?? '') ? meetOnly : 'Enter a Google Meet link with a meeting code.');
  }
  if (source?.kind !== 'open') throw new Error('Choose a meeting source.');
  const links = new Map();
  for (const tab of tabs) {
    const code = meetingTabCode(tab);
    if (code && !links.has(code)) links.set(code, parseMeeting(tab.url).link);
  }
  // Without site access to meet.google.com Chrome hides Meet tab addresses, so an open meeting can look missing.
  if (!links.size) {
    throw new Error('Open a Google Meet tab or paste its link. If a Meet tab is already open, allow this ' +
      'extension on meet.google.com (Site access in chrome://extensions), or paste the link.');
  }
  if (links.size > 1) throw new Error('Multiple meetings are open. Paste the link for the meeting you want.');
  return [...links.values()][0];
}

export const meetingTabsQuery = { url: ['https://meet.google.com/*'] };
export const launchKey = link => 'miaMeetLaunch:' + meetingCode(link);

const statusByName = {
  scheduled: 'joining', created: 'sent', active: 'sent', joining: 'joining',
  inwaitingroom: 'waiting', waitingroom: 'waiting', waitingforadmission: 'waiting',
  inmeeting: 'admitted', recording: 'admitted', recordingpermissionallowed: 'admitted', leaving: 'leaving',
  stopped: 'ended', kicked: 'ended', done: 'ended', mediaprocessing: 'ended', mediaexpired: 'ended',
  audioprocessing: 'ended', videoprocessing: 'ended', uploading: 'ended', transcriptionready: 'ended',
  failed: 'failed', error: 'failed', denied: 'failed', notallowed: 'failed', recordingpermissiondenied: 'failed',
  cantjoincall: 'failed', signinrequired: 'failed', cancelled: 'failed', canceled: 'failed'
};

export const launchStatus = {
  unknown: 'Send could not be confirmed. You can retry the same request.',
  sent: 'Request sent. Checking whether Mia has joined…',
  joining: 'Joining', waiting: 'Waiting for admission', admitted: 'In meeting', leaving: 'Leaving',
  ended: 'Mia has left the meeting.', failed: 'MeetStream reported that Mia could not join or stay in the meeting.',
  rejected: 'MeetStream rejected the send request.'
};

export const launchIsTerminal = status => ['ended', 'failed', 'rejected'].includes(status);

function requestOptions(apiKey, method, body, idempotencyKey) {
  return {
    method, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Token ${apiKey}`,
      ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey })
    },
    ...(body && { body: JSON.stringify(body) })
  };
}

async function credentialScope(apiKey) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sendToMeeting({ link, agentId, confirmedIntent, retry, read, write, apiKey, fetchImpl = fetch }) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('Choose an agent.');
  const previous = await read();
  const scope = await credentialScope(apiKey);
  if (retry) {
    // A retry resends the stored request; the same key with a different link would not be the same request.
    if (previous?.status !== 'unknown' || previous.intent !== confirmedIntent || previous.agentId !== agentId ||
        previous.link !== link) {
      throw new Error('This send request changed. Check the current status.');
    }
  } else if (previous && !launchIsTerminal(previous.status)) {
    throw new Error('There is already an active or unconfirmed send for this meeting.');
  } else if (previous?.intent !== confirmedIntent) {
    throw new Error('This send request changed. Review it again before sending.');
  }
  if (retry && previous.scope !== scope) throw new Error('Restore the original MeetStream key in Options before retrying.');

  const entry = retry ? previous : { agentId, link, scope, intent: crypto.randomUUID(), status: 'unknown' };
  // Persist the intent before sending, including across extension worker or browser restart.
  await write(entry);
  const body = { meeting_link: entry.link, agent_config_id: entry.agentId, audio_required: false, video_required: false };
  let response;
  try {
    response = await fetchImpl(`${botsEndpoint}/create_bot`, requestOptions(apiKey, 'POST', body, entry.intent));
  } catch {
    return;
  }

  if ([201, 507].includes(response.status)) {
    const data = await response.json().catch(() => null);
    if (typeof data?.bot_id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(data.bot_id)) {
      await write({ ...entry, status: 'sent', botId: data.bot_id });
    }
  } else if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    // A replay only proves rejection of this attempt. A prior ambiguous attempt may still have succeeded.
    if (!retry) await write({ ...entry, status: 'rejected' });
  }
}

export async function refreshMeetingStatus({ read, write, apiKey, fetchImpl = fetch }) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  const entry = await read();
  if (!entry?.botId || launchIsTerminal(entry.status)) throw new Error('There is no active request to refresh.');
  let response;
  try {
    response = await fetchImpl(`${botsEndpoint}/${encodeURIComponent(entry.botId)}/status`, requestOptions(apiKey, 'GET'));
  } catch {
    throw new Error('Could not refresh Mia’s status. Try again.');
  }
  const data = response.ok ? await response.json().catch(() => null) : null;
  const name = typeof data?.status === 'string' ? data.status.toLowerCase().replace(/[\s_-]/g, '') : '';
  if (!Object.hasOwn(statusByName, name) || (data.bot_id !== undefined && data.bot_id !== entry.botId)) {
    throw new Error('Could not confirm Mia’s current status. Try again.');
  }
  await write({ ...entry, status: statusByName[name] });
}
